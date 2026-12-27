/*
 * Animated Credits overlay for YouTube Unchanged.
 */

import { t } from 'i18next';

const STYLE_ID = 'ytu-credits-style';
const OVERLAY_ID = 'ytu-credits-overlay';

function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
#${OVERLAY_ID} {
    position: fixed; inset: 0; z-index: 2147483646;
    display: flex; align-items: center; justify-content: center;
    background: rgba(5, 3, 12, 0.86);
    font-family: Roboto, "Noto Sans", Arial, sans-serif;
    color: #f3e9ff; animation: ytuCreditsFade .25s ease-out;
}
#${OVERLAY_ID} .ytu-credits-card {
    box-sizing: border-box; width: min(920px, 84vw); max-height: 86vh; overflow: hidden;
    padding: 38px 48px 30px; border-radius: 30px;
    background: linear-gradient(135deg, #1c0f33, #2a0d3f 55%, #38103f);
    border: 1px solid rgba(255, 90, 190, 0.35);
    box-shadow: 0 0 90px rgba(255, 45, 160, 0.35), 0 24px 60px rgba(0, 0, 0, 0.55);
    text-align: center;
}
#${OVERLAY_ID} .ytu-credits-title {
    margin: 0; font-size: 46px; font-weight: 800; letter-spacing: .5px;
    background: linear-gradient(90deg, #ff35c8, #b13bff 55%, #3d5bff);
    -webkit-background-clip: text; background-clip: text; color: transparent;
}
#${OVERLAY_ID} .ytu-credits-sub {
    margin: 6px 0 24px; font-size: 20px; color: #c9b6e6; letter-spacing: 2px; text-transform: uppercase;
}
#${OVERLAY_ID} .ytu-credit {
    display: flex; flex-direction: column; align-items: center; margin: 14px 0;
}
#${OVERLAY_ID} .ytu-credit-name {
    font-size: 29px; font-weight: 800; line-height: 1.2; color: #f3e9ff;
    padding: 2px 8px;
}
#${OVERLAY_ID} .ytu-credit-role {
    margin-top: 5px; font-size: 19px; line-height: 1.35; color: #d9c9f2; max-width: 760px;
}
#${OVERLAY_ID} .ai-name { animation: ytuAiRainbow 5s linear infinite; }
#${OVERLAY_ID} .user-name { animation: ytuUserPalette 5s linear infinite; }
#${OVERLAY_ID} .ytu-credits-hint {
    margin-top: 22px; font-size: 17px; color: #a895c4;
}
@keyframes ytuCreditsFade { from { opacity: 0; } to { opacity: 1; } }
@keyframes ytuAiRainbow {
    0%, 68% { color: #f3e9ff; text-shadow: none; }
    72% { color: #ff4040; text-shadow: 0 0 18px rgba(255, 64, 64, .8); }
    76% { color: #ff9a2e; text-shadow: 0 0 18px rgba(255, 154, 46, .8); }
    80% { color: #ffe94a; text-shadow: 0 0 18px rgba(255, 233, 74, .8); }
    84% { color: #52ff7a; text-shadow: 0 0 18px rgba(82, 255, 122, .8); }
    88% { color: #35e6ff; text-shadow: 0 0 18px rgba(53, 230, 255, .8); }
    92% { color: #4f7cff; text-shadow: 0 0 18px rgba(79, 124, 255, .8); }
    96% { color: #c04dff; text-shadow: 0 0 18px rgba(192, 77, 255, .8); }
    100% { color: #f3e9ff; text-shadow: none; }
}
@keyframes ytuUserPalette {
    0%, 68% { color: #f3e9ff; text-shadow: none; }
    72% { color: #ff35c8; text-shadow: 0 0 18px rgba(255, 53, 200, .85); }
    77% { color: #ff2fa8; text-shadow: 0 0 18px rgba(255, 47, 168, .85); }
    82% { color: #ff0066; text-shadow: 0 0 18px rgba(255, 0, 102, .85); }
    87% { color: #b13bff; text-shadow: 0 0 18px rgba(177, 59, 255, .85); }
    92% { color: #6b0878; text-shadow: 0 0 18px rgba(177, 59, 255, .85); }
    96% { color: #3d5bff; text-shadow: 0 0 18px rgba(61, 91, 255, .85); }
    100% { color: #f3e9ff; text-shadow: none; }
}
`;
    document.head.appendChild(style);
}

function closeCredits() {
    const overlay = document.getElementById(OVERLAY_ID);
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('keyup', onKeyDown, true);
    document.removeEventListener('keypress', onKeyDown, true);
}

let closing = false;
function onKeyDown(evt) {
    const code = evt.keyCode || evt.which || evt.key;
    const isBack = code === 27 || code === 4 || code === 461 || evt.key === 'Escape' || evt.key === 'GoBack' || evt.key === 'Backspace';
    const isOk = code === 13 || code === 23 || evt.key === 'Enter';
    if (isBack || isOk) {
        evt.preventDefault();
        evt.stopPropagation();
        if (evt.type === 'keydown' && !closing) {
            closing = true;
            closeCredits();
            setTimeout(() => { closing = false; }, 200);
        }
        return false;
    }
}

export function showCreditsOverlay() {
    injectStyle();
    if (document.getElementById(OVERLAY_ID)) return;
    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.innerHTML = `
<div class="ytu-credits-card">
  <h1 class="ytu-credits-title">YouTube Unchanged</h1>
  <div class="ytu-credits-sub">Credits</div>
  <div class="ytu-credit">
    <div class="ytu-credit-name ai-name">DeepSeek V4.1 Flash</div>
    <div class="ytu-credit-role">AI development assistant — Discord Rich Presence, Android TV / Mi Box S port, companion service, rebranding, optimizations &amp; bug fixing</div>
  </div>
  <div class="ytu-credit">
    <div class="ytu-credit-name user-name">batch-data (Fath)</div>
    <div class="ytu-credit-role">Project owner &amp; commissioner — idea, Discord application setup, logo/header/banner artwork, Tizen &amp; Mi Box S testing and direction</div>
  </div>
  <div class="ytu-credit">
    <div class="ytu-credit-name">Reis Can (reisxd)</div>
    <div class="ytu-credit-role">Creator of TizenTube, the base project this personal fork is built on</div>
  </div>
  <div class="ytu-credit">
    <div class="ytu-credit-name">MorpheApp</div>
    <div class="ytu-credit-role">YouTube Morphe — inspiration and reference for the Discord Rich Presence behaviour</div>
  </div>
  <div class="ytu-credit">
    <div class="ytu-credit-name">Zyborg777</div>
    <div class="ytu-credit-role">Original TizenTube branding, logo and banner concept</div>
  </div>
  <div class="ytu-credits-hint">Press Back or OK to close</div>
</div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', function () { closeCredits(); });
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyDown, true);
    document.addEventListener('keypress', onKeyDown, true);
}
