const stage = document.getElementById('stage') || document.body;
const game = document.querySelector('iframe');
const expand = document.getElementById('expand');
const exit = document.getElementById('exit');

if (game) {
  game.addEventListener('load', () => stage.classList.remove('loading'), { once: true });
}

const target = stage.requestFullscreen ? stage : game;
if (document.fullscreenEnabled && target?.requestFullscreen) {
  expand.hidden = false;
  expand.addEventListener('click', async () => {
    try { await target.requestFullscreen(); }
    catch { expand.hidden = true; }
  });
}

exit?.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
});
