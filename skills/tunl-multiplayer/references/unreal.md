# tunlMP — Unreal Engine 5 Integration Reference (C++)

Uses Unreal Engine's built-in `WebSockets`, `HTTP`, and `Json` modules (zero third-party plugins).

## 1. Enable Modules in `<Project>.Build.cs`

```csharp
PublicDependencyModuleNames.AddRange(new string[] {
    "Core", "CoreUObject", "Engine", "InputCore",
    "WebSockets", "HTTP", "Json", "JsonUtilities"
});
```

## 2. Connect & Sync via `FWebSocketsModule` + `mp-gate`

```cpp
#include "WebSocketsModule.h"
#include "IWebSocket.h"
#include "HttpModule.h"
#include "Interfaces/IHttpRequest.h"
#include "Interfaces/IHttpResponse.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"

static const FString GateUrl = TEXT("https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/mp-gate/v1/connect");
static const FString AnonKey = TEXT("sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i");
static const FString DefaultWsUrl =
    TEXT("wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0");

void UTunlMPSubsystem::JoinRoom(const FString& GameId, const FString& RoomCode)
{
    MyId = FString::Printf(TEXT("p_%d"), FMath::RandRange(100000, 999999));
    Topic = FString::Printf(TEXT("realtime:mp:%s:%s"), *GameId.ToLower(), *RoomCode.ToUpper());
    WsUrl = DefaultWsUrl;

    // 1. Open WebSocket immediately
    ConnectSocket();

    // 2. Meter + verify relay URL via mp-gate in parallel
    TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Req = FHttpModule::Get().CreateRequest();
    Req->SetURL(GateUrl);
    Req->SetVerb(TEXT("POST"));
    Req->SetHeader(TEXT("apikey"), AnonKey);
    Req->SetHeader(TEXT("Content-Type"), TEXT("application/json"));
    Req->SetContentAsString(FString::Printf(
        TEXT("{\"game_id\":\"%s\",\"room_code\":\"%s\",\"player_id\":\"%s\",\"engine\":\"unreal\"}"),
        *GameId.ToLower(), *RoomCode.ToUpper(), *MyId));

    Req->OnProcessRequestComplete().BindLambda([this](FHttpRequestPtr, FHttpResponsePtr Res, bool bOk) {
        if (!bOk || !Res.IsValid()) return;
        if (Res->GetResponseCode() == 429) {
            if (Socket.IsValid()) Socket->Close();
            UE_LOG(LogTemp, Warning, TEXT("[tunlMP] Game CCU limit reached: %s"), *Res->GetContentAsString());
            return;
        }
        TSharedPtr<FJsonObject> Json;
        TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Res->GetContentAsString());
        if (FJsonSerializer::Deserialize(Reader, Json) && Json.IsValid()) {
            FString NextUrl = Json->GetStringField(TEXT("ws_url"));
            FString NextTopic = Json->GetStringField(TEXT("topic"));
            if (!NextUrl.IsEmpty() && (NextUrl != WsUrl || NextTopic != Topic)) {
                WsUrl = NextUrl;
                if (!NextTopic.IsEmpty()) Topic = NextTopic;
                ConnectSocket();
            }
        }
    });
    Req->ProcessRequest();
}

void UTunlMPSubsystem::ConnectSocket()
{
    if (Socket.IsValid()) Socket->Close();
    Socket = FWebSocketsModule::Get().CreateWebSocket(WsUrl);

    Socket->OnConnected().AddLambda([this]() {
        FString Join = FString::Printf(
            TEXT("{\"topic\":\"%s\",\"event\":\"phx_join\",\"payload\":{\"config\":{\"broadcast\":{\"self\":false},\"presence\":{\"key\":\"%s\"}}},\"ref\":\"1\"}"),
            *Topic, *MyId);
        Socket->Send(Join);
    });

    Socket->OnMessage().AddLambda([this](const FString& Message) {
        // Parse with FJsonSerializer:
        // event == "broadcast":
        //   payload.event == "__state"  -> update remote actor target FVector (interp via FMath::VInterpTo)
        //   payload.event == "__shared" -> apply host shared world state
        //   other event                 -> dispatch gameplay event
    });

    Socket->Connect();
}
```

## Timers & Interpolation
- Send `{"topic":"phoenix","event":"heartbeat","payload":{},"ref":"2"}` every **25s**.
- Send `POST .../mp-gate/v1/heartbeat` every **45s** to keep live CCU fresh.
- Throttle `__state` broadcasts to **15 Hz** (`0.066s`).
- Smooth remote actors in `Tick(DeltaTime)` using `FMath::VInterpTo(CurrentLoc, TargetLoc, DeltaTime, 14.0f)`.
