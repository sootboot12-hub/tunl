# tunlMP — Unity Integration Reference (C#)

Uses Unity's built-in `System.Net.WebSockets.ClientWebSocket` and `UnityWebRequest` — zero NuGet or Asset Store dependencies.

## Setup
1. Save as `Assets/Scripts/TunlMP.cs` and attach to a persistent GameObject.
2. Set `gameId` to a unique kebab-case slug for your game.
3. Subscribe to `OnBroadcastJson` and `OnConnectionError` in your game manager.

```csharp
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEngine;
using UnityEngine.Networking;

public class TunlMP : MonoBehaviour
{
    private const string GateUrl = "https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/mp-gate";
    private const string AnonKey = "sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i";
    private const string DefaultWsUrl =
        "wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0";

    public string gameId = "my-unity-game";
    public string roomCode = "MP-LIVE";
    public string playerName = "UnityPlayer";
    public string myId;

    public event Action<string> OnBroadcastJson;
    public event Action<string> OnConnectionError;

    private string _wsUrl = DefaultWsUrl;
    private string _topic;
    private ClientWebSocket _ws;
    private CancellationTokenSource _cts;
    private readonly ConcurrentQueue<string> _incoming = new ConcurrentQueue<string>();
    private int _ref = 1;
    private float _hbTimer;
    private float _gateHbTimer;
    private float _sendTimer;
    private string _pendingStateJson;

    [Serializable]
    private class GateResponse
    {
        public bool allowed;
        public string topic;
        public string ws_url;
        public string error;
    }

    async void Start()
    {
        myId = "p_" + Guid.NewGuid().ToString("N").Substring(0, 8);
        _topic = $"realtime:mp:{gameId.ToLowerInvariant()}:{roomCode.ToUpperInvariant()}";

        // Open WebSocket immediately and run mp-gate check in parallel
        StartCoroutine(CallGateCoroutine("/v1/connect", isConnect: true));
        await ConnectSocketAsync();
    }

    public async Task ConnectSocketAsync()
    {
        _cts?.Cancel();
        _ws?.Dispose();
        _cts = new CancellationTokenSource();
        _ws = new ClientWebSocket();

        await _ws.ConnectAsync(new Uri(_wsUrl), _cts.Token);
        await SendRawAsync(
            $"{{\"topic\":\"{_topic}\",\"event\":\"phx_join\",\"payload\":{{\"config\":{{\"broadcast\":{{\"self\":false}},\"presence\":{{\"key\":\"{myId}\"}}}}}},\"ref\":\"{_ref++}\"}}"
        );
        _ = ReceiveLoopAsync();
    }

    /// Pass JSON object for local player state, e.g. "{\"x\":1.2,\"y\":0,\"z\":3.4}"
    public void SetStateJson(string stateJson) => _pendingStateJson = stateJson;

    public void EmitJson(string eventName, string dataJson)
    {
        var msg = $"{{\"topic\":\"{_topic}\",\"event\":\"broadcast\",\"payload\":{{\"type\":\"broadcast\",\"event\":\"{eventName}\",\"payload\":{{\"__from\":\"{myId}\",\"__fromName\":\"{playerName}\",\"data\":{dataJson}}}}},\"ref\":\"{_ref++}\"}}";
        _ = SendRawAsync(msg);
    }

    public void SetSharedJson(string sharedJson)
    {
        var msg = $"{{\"topic\":\"{_topic}\",\"event\":\"broadcast\",\"payload\":{{\"type\":\"broadcast\",\"event\":\"__shared\",\"payload\":{{\"from\":\"{myId}\",\"shared\":{sharedJson}}}}},\"ref\":\"{_ref++}\"}}";
        _ = SendRawAsync(msg);
    }

    void Update()
    {
        while (_incoming.TryDequeue(out var raw))
        {
            if (raw.Contains("\"event\":\"broadcast\""))
                OnBroadcastJson?.Invoke(raw);
        }

        if (_ws == null || _ws.State != WebSocketState.Open) return;

        _hbTimer += Time.deltaTime;
        if (_hbTimer >= 25f)
        {
            _hbTimer = 0f;
            _ = SendRawAsync($"{{\"topic\":\"phoenix\",\"event\":\"heartbeat\",\"payload\":{{}},\"ref\":\"{_ref++}\"}}");
        }

        _gateHbTimer += Time.deltaTime;
        if (_gateHbTimer >= 45f)
        {
            _gateHbTimer = 0f;
            StartCoroutine(CallGateCoroutine("/v1/heartbeat", isConnect: false));
        }

        _sendTimer += Time.deltaTime;
        if (_pendingStateJson != null && _sendTimer >= 0.066f) // ~15 Hz
        {
            _sendTimer = 0f;
            var st = _pendingStateJson;
            _pendingStateJson = null;
            var msg = $"{{\"topic\":\"{_topic}\",\"event\":\"broadcast\",\"payload\":{{\"type\":\"broadcast\",\"event\":\"__state\",\"payload\":{{\"id\":\"{myId}\",\"name\":\"{playerName}\",\"state\":{st}}}}},\"ref\":\"{_ref++}\"}}";
            _ = SendRawAsync(msg);
        }
    }

    private IEnumerator CallGateCoroutine(string path, bool isConnect)
    {
        var body = $"{{\"game_id\":\"{gameId}\",\"room_code\":\"{roomCode}\",\"player_id\":\"{myId}\",\"engine\":\"unity\"}}";
        using var req = new UnityWebRequest(GateUrl + path, "POST");
        req.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(body));
        req.downloadHandler = new DownloadHandlerBuffer();
        req.SetRequestHeader("apikey", AnonKey);
        req.SetRequestHeader("Content-Type", "application/json");
        yield return req.SendWebRequest();

        if (!isConnect) yield break;
        var text = req.downloadHandler?.text ?? "";
        if (req.responseCode == 429)
        {
            var err = JsonUtility.FromJson<GateResponse>(text);
            _cts?.Cancel();
            _ws?.Dispose();
            OnConnectionError?.Invoke(string.IsNullOrEmpty(err?.error) ? "Concurrent player limit reached." : err.error);
            yield break;
        }
        if (req.result == UnityWebRequest.Result.Success && !string.IsNullOrEmpty(text))
        {
            var resp = JsonUtility.FromJson<GateResponse>(text);
            if (resp != null && resp.allowed && (!string.IsNullOrEmpty(resp.ws_url) && resp.ws_url != _wsUrl || !string.IsNullOrEmpty(resp.topic) && resp.topic != _topic))
            {
                if (!string.IsNullOrEmpty(resp.ws_url)) _wsUrl = resp.ws_url;
                if (!string.IsNullOrEmpty(resp.topic)) _topic = resp.topic;
                _ = ConnectSocketAsync();
            }
        }
    }

    private async Task ReceiveLoopAsync()
    {
        var buf = new byte[16384];
        while (_ws != null && _ws.State == WebSocketState.Open && !_cts.IsCancellationRequested)
        {
            var res = await _ws.ReceiveAsync(new ArraySegment<byte>(buf), _cts.Token);
            if (res.MessageType == WebSocketMessageType.Close) break;
            _incoming.Enqueue(Encoding.UTF8.GetString(buf, 0, res.Count));
        }
    }

    private async Task SendRawAsync(string json)
    {
        if (_ws == null || _ws.State != WebSocketState.Open) return;
        var bytes = Encoding.UTF8.GetBytes(json);
        await _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, _cts.Token);
    }

    void OnDestroy()
    {
        _cts?.Cancel();
        _ws?.Dispose();
    }
}
```

## Smooth Interpolation in Unity
```csharp
transform.position = Vector3.Lerp(transform.position, targetPos, Mathf.Min(1f, Time.deltaTime * 14f));
```
