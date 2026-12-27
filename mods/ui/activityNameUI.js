/*
 * Custom Discord activity name editor for YouTube Unchanged.
 *
 * A TV-remote friendly on-screen keyboard overlay (no native text inputs).
 * Saves to config and forces a presence refresh immediately.
 */

import { t } from 'i18next';
import { configRead, configWrite, defaultDiscordCustomActivityName } from '../config.js';
import { forcePublish } from '../features/discordRPC.js';
import { showToast } from './ytUI.js';

const STYLE_MARKER = '/* ytu-activity-name */';
const OVERLAY_ID = 'ytu-activity-name';
const MAX_LENGTH = 128;
const BASE = 'settings.options.discordRPC.customName';

const ROWS = [
    [
        { type: 'char', value: 'A' }, { type: 'char', value: 'B' }, { type: 'char', value: 'C' },
        { type: 'char', value: 'D' }, { type: 'char', value: 'E' }, { type: 'char', value: 'F' },
        { type: 'char', value: 'G' }, { type: 'char', value: 'H' }, { type: 'char', value: 'I' },
        { type: 'char', value: 'J' }
    ],
    [
        { type: 'char', value: 'K' }, { type: 'char', value: 'L' }, { type: 'char', value: 'M' },
        { type: 'char', value: 'N' }, { type: 'char', value: 'O' }, { type: 'char', value: 'P' },
        { type: 'char', value: 'Q' }, { type: 'char', value: 'R' }, { type: 'char', value: 'S' },
        { type: 'char', value: 'T' }
    ],
    [
        { type: 'char', value: 'U' }, { type: 'char', value: 'V' }, { type: 'char', value: 'W' },
        { type: 'char', value: 'X' }, { type: 'char', value: 'Y' }, { type: 'char', value: 'Z' },
        { type: 'char', value: '0' }, { type: 'char', value: '1' }, { type: 'char', value: '2' },
        { type: 'char', value: '3' }
    ],
    [
        { type: 'char', value: '4' }, { type: 'char', value: '5' }, { type: 'char', value: '6' },
        { type: 'char', value: '7' }, { type: 'char', value: '8' }, { type: 'char', value: '9' },
        { type: 'char', value: '.' }, { type: 'char', value: '-' }, { type: 'char', value: '_' },
        { type: 'char', value: '?' }
    ],
    [
        { type: 'space', labelKey: 'space', width: 150 },
        { type: 'backspace', labelKey: 'backspace', width: 160 },
        { type: 'clear', labelKey: 'clear', width: 120 },
        { type: 'insert', value: '{video.name}', labelKey: 'videoPlaceholder', width: 160 },
        { type: 'insert', value: '{channel.name}', labelKey: 'channelPlaceholder', width: 180 }
    ],
    [
        { type: 'reset', labelKey: 'reset', width: 230 },
        { type: 'save', labelKey: 'save', width: 150, accent: true },
        { type: 'cancel', labelKey: 'cancel', width: 140 }
    ]
];

const CSS = `
#${OVERLAY_ID} {
    position: fixed; inset: 0; z-index: 2147483646;
    display: flex; align-items: center; justify-content: center;
    background: rgba(5, 3, 12, 0.88);
    font-family: Roboto, "Noto Sans", Arial, sans-serif;
    color: #f3e9ff; animation: ytuAnFade .2s ease-out;
}
#${OVERLAY_ID} .ytu-an-card {
    box-sizing: border-box; width: min(1000px, 92vw); max-height: 94vh;
    padding: 22px 30px 20px; border-radius: 28px;
    background: linear-gradient(135deg, #1c0f33, #2a0d3f 55%, #38103f);
    border: 1px solid rgba(255, 90, 190, 0.35);
    box-shadow: 0 0 90px rgba(255, 45, 160, 0.35), 0 24px 60px rgba(0, 0, 0, 0.55);
    text-align: center;
}
#${OVERLAY_ID} .ytu-an-title {
    margin: 0; font-size: 34px; font-weight: 800; letter-spacing: .3px;
    background: linear-gradient(90deg, #ff35c8, #b13bff 55%, #3d5bff);
    -webkit-background-clip: text; background-clip: text; color: transparent;
}
#${OVERLAY_ID} .ytu-an-sub { margin: 4px 0 12px; font-size: 17px; color: #c9b6e6; }
#${OVERLAY_ID} .ytu-an-preview {
    display: flex; align-items: baseline; justify-content: center; gap: 10px;
    min-height: 58px; box-sizing: border-box; padding: 10px 18px; margin: 0 auto 8px;
    width: 100%; border-radius: 18px; background: rgba(8, 5, 18, 0.78);
    border: 1px solid rgba(255, 90, 190, 0.25);
    font-size: 27px; font-weight: 700; overflow: hidden; white-space: nowrap;
}
#${OVERLAY_ID} .ytu-an-prefix { color: #a895c4; font-weight: 600; }
#${OVERLAY_ID} .ytu-an-value { color: #ffffff; overflow: hidden; text-overflow: ellipsis; }
#${OVERLAY_ID} .ytu-an-value.ytu-an-placeholder { color: #7e6c9e; font-weight: 500; }
#${OVERLAY_ID} .ytu-an-meta {
    display: flex; justify-content: space-between; align-items: center;
    margin: 0 4px 10px; font-size: 15px; color: #a895c4;
}
#${OVERLAY_ID} .ytu-an-row { display: flex; justify-content: center; gap: 8px; margin-bottom: 8px; }
#${OVERLAY_ID} .ytu-an-key {
    box-sizing: border-box; height: 46px; min-width: 56px; padding: 0 12px;
    display: flex; align-items: center; justify-content: center;
    border-radius: 13px; background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.10);
    color: #f3e9ff; font-size: 23px; font-weight: 700; white-space: nowrap;
}
#${OVERLAY_ID} .ytu-an-key.ytu-an-small { font-size: 17px; }
#${OVERLAY_ID} .ytu-an-key.ytu-an-accent { background: rgba(255, 53, 200, 0.22); border-color: rgba(255, 53, 200, 0.45); }
#${OVERLAY_ID} .ytu-an-key.ytu-an-focused {
    background: linear-gradient(135deg, #ff35c8, #b13bff);
    border-color: #ffd6f4; color: #ffffff;
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.55), 0 0 24px rgba(255, 53, 200, 0.85);
    transform: scale(1.04);
}
@keyframes ytuAnFade { from { opacity: 0; } to { opacity: 1; } }
`;

let overlay = null;
let focusRow = 0;
let focusCol = 0;
let draft = '';
let keyEls = [];
let valueEl = null;
let counterEl = null;
let listenersAttached = false;

function injectStyle() {
    const existing = document.querySelector('style[nonce]');
    if (existing) {
        if (existing.textContent.indexOf(STYLE_MARKER) === -1) {
            existing.textContent += CSS + STYLE_MARKER;
        }
        return;
    }
    const styles = document.querySelectorAll('style');
    for (let i = 0; i < styles.length; i++) {
        if (styles[i].textContent && styles[i].textContent.indexOf(STYLE_MARKER) !== -1) return;
    }
    const style = document.createElement('style');
    style.textContent = CSS + STYLE_MARKER;
    document.head.appendChild(style);
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
}

function labelOf(key) {
    if (key.labelKey) return t(BASE + '.' + key.labelKey);
    return key.value;
}

function renderDraft() {
    if (!valueEl) return;
    valueEl.textContent = draft || defaultDiscordCustomActivityName;
    valueEl.className = 'ytu-an-value' + (draft ? '' : ' ytu-an-placeholder');
    if (counterEl) counterEl.textContent = draft.length + '/' + MAX_LENGTH;
}

function renderFocus() {
    for (let r = 0; r < keyEls.length; r++) {
        for (let c = 0; c < keyEls[r].length; c++) {
            const focused = r === focusRow && c === focusCol;
            if (focused) keyEls[r][c].classList.add('ytu-an-focused');
            else keyEls[r][c].classList.remove('ytu-an-focused');
        }
    }
}

function move(dx, dy) {
    if (dx !== 0) {
        const len = ROWS[focusRow].length;
        focusCol = (focusCol + dx + len) % len;
    }
    if (dy !== 0) {
        const nextRow = Math.max(0, Math.min(ROWS.length - 1, focusRow + dy));
        focusRow = nextRow;
        if (focusCol >= ROWS[focusRow].length) focusCol = ROWS[focusRow].length - 1;
    }
    renderFocus();
}

function append(text) {
    if (draft.length + text.length > MAX_LENGTH) return;
    draft += text;
    renderDraft();
}

function save() {
    let value = draft.replace(/^\s+|\s+$/g, '');
    if (!value) value = defaultDiscordCustomActivityName;
    configWrite('discordCustomActivityName', value);
    configWrite('discordActivityName', 'custom');
    forcePublish();
    showToast(
        t(BASE + '.savedTitle'),
        t(BASE + '.savedSubtitle', { name: value })
    );
    closeActivityNameEditor();
}

function resetToDefault() {
    configWrite('discordCustomActivityName', defaultDiscordCustomActivityName);
    configWrite('discordActivityName', 'youtube_unchanged');
    forcePublish();
    showToast(t(BASE + '.resetTitle'), t(BASE + '.resetSubtitle'));
    closeActivityNameEditor();
}

function activate() {
    const key = ROWS[focusRow][focusCol];
    switch (key.type) {
        case 'char':
            append(key.value);
            break;
        case 'space':
            append(' ');
            break;
        case 'backspace':
            draft = draft.slice(0, -1);
            renderDraft();
            break;
        case 'clear':
            draft = '';
            renderDraft();
            break;
        case 'insert':
            append(key.value);
            break;
        case 'save':
            save();
            break;
        case 'reset':
            resetToDefault();
            break;
        case 'cancel':
            closeActivityNameEditor();
            break;
    }
}

function getAction(evt) {
    const kc = evt.keyCode || evt.which;
    const key = evt.key;
    if (kc === 37 || key === 'ArrowLeft') return 'left';
    if (kc === 39 || key === 'ArrowRight') return 'right';
    if (kc === 38 || key === 'ArrowUp') return 'up';
    if (kc === 40 || key === 'ArrowDown') return 'down';
    if (kc === 13 || kc === 23 || kc === 32 || key === 'Enter') return 'ok';
    if (kc === 27 || kc === 4 || kc === 461 || kc === 10009 || kc === 8 || key === 'Escape' || key === 'GoBack' || key === 'Backspace') return 'back';
    return '';
}

function swallow(evt) {
    const act = getAction(evt);
    if (!act) return;
    evt.preventDefault();
    evt.stopPropagation();
    if (evt.stopImmediatePropagation) evt.stopImmediatePropagation();
}

function onKeyDown(evt) {
    const act = getAction(evt);
    if (!act) return;
    evt.preventDefault();
    evt.stopPropagation();
    if (evt.stopImmediatePropagation) evt.stopImmediatePropagation();
    if (act === 'left') move(-1, 0);
    else if (act === 'right') move(1, 0);
    else if (act === 'up') move(0, -1);
    else if (act === 'down') move(0, 1);
    else if (act === 'ok') {
        if (!evt.repeat) activate();
    } else if (act === 'back') {
        closeActivityNameEditor();
    }
}

function onKeyUp(evt) {
    swallow(evt);
}

function attachListeners() {
    if (listenersAttached) return;
    listenersAttached = true;
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('keypress', onKeyUp, true);
}

function detachListeners() {
    if (!listenersAttached) return;
    listenersAttached = false;
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('keyup', onKeyUp, true);
    document.removeEventListener('keypress', onKeyUp, true);
}

export function closeActivityNameEditor() {
    detachListeners();
    const existing = document.getElementById(OVERLAY_ID);
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    overlay = null;
    keyEls = [];
    valueEl = null;
    counterEl = null;
}

export function openActivityNameEditor() {
    if (document.getElementById(OVERLAY_ID)) return;
    injectStyle();
    draft = String(configRead('discordCustomActivityName') || defaultDiscordCustomActivityName);

    overlay = el('div');
    overlay.id = OVERLAY_ID;
    const card = el('div', 'ytu-an-card');
    card.appendChild(el('h1', 'ytu-an-title', t(BASE + '.title')));
    card.appendChild(el('div', 'ytu-an-sub', t(BASE + '.subtitle')));

    const preview = el('div', 'ytu-an-preview');
    preview.appendChild(el('span', 'ytu-an-prefix', t(BASE + '.previewPrefix')));
    valueEl = el('span', 'ytu-an-value');
    preview.appendChild(valueEl);
    card.appendChild(preview);

    const meta = el('div', 'ytu-an-meta');
    meta.appendChild(el('span', 'ytu-an-hint', t(BASE + '.hint')));
    counterEl = el('span', 'ytu-an-counter');
    meta.appendChild(counterEl);
    card.appendChild(meta);

    keyEls = [];
    for (let r = 0; r < ROWS.length; r++) {
        const rowEl = el('div', 'ytu-an-row');
        const rowKeys = [];
        for (let c = 0; c < ROWS[r].length; c++) {
            const key = ROWS[r][c];
            let cls = 'ytu-an-key';
            if (key.type !== 'char' || (key.value !== undefined && String(key.value).length > 2)) cls += ' ytu-an-small';
            if (key.accent) cls += ' ytu-an-accent';
            const keyEl = el('div', cls, labelOf(key));
            if (key.width) keyEl.style.width = key.width + 'px';
            keyEl.setAttribute('role', 'button');
            (function (rowIndex, colIndex) {
                keyEl.addEventListener('click', function () {
                    focusRow = rowIndex;
                    focusCol = colIndex;
                    renderFocus();
                    activate();
                });
            })(r, c);
            rowEl.appendChild(keyEl);
            rowKeys.push(keyEl);
        }
        keyEls.push(rowKeys);
        card.appendChild(rowEl);
    }

    overlay.appendChild(card);
    document.body.appendChild(overlay);
    renderDraft();

    // Start on Save: the default is usually already right, and arrows move up into the keys.
    focusRow = ROWS.length - 1;
    focusCol = 1;
    renderFocus();
    attachListeners();
}
