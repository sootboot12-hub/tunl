const game = document.querySelector('iframe');
const expand = document.getElementById('expand');
if (document.fullscreenEnabled && game.requestFullscreen) {
  expand.hidden = false;
  expand.addEventListener('click', async () => {
    try { await game.requestFullscreen(); }
    catch { expand.hidden = true; }
  });
}
