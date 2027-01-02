// Drop-in Embeddable Script for the tunl.ac Live Data Widget
// Usage on any site:
//   <script src="https://tunl.ac/widget/embed.js" data-width="380" data-height="460"></script>
(() => {
  const cur = document.currentScript;
  const width = cur?.dataset?.width || '380';
  const height = cur?.dataset?.height || '460';
  const compact = cur?.dataset?.compact !== '0' ? '1' : '0';
  const srcBase = cur?.src ? new URL('./', cur.src).href : 'https://tunl.ac/widget/';
  const frame = document.createElement('iframe');
  frame.src = `${srcBase}?compact=${compact}`;
  frame.title = 'tunl.ac live data widget';
  frame.loading = 'lazy';
  frame.width = width;
  frame.height = height;
  frame.style.border = '0';
  frame.style.borderRadius = '10px';
  frame.style.overflow = 'hidden';
  frame.style.maxWidth = '100%';
  frame.style.display = 'block';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups');
  if (cur && cur.parentNode) {
    cur.parentNode.insertBefore(frame, cur.nextSibling);
  } else {
    document.body.appendChild(frame);
  }
})();
