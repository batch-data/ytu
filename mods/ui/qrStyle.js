/*
 * Telegram-style QR renderer for YouTube Unchanged.
 *
 * Generates a rounded white card with soft rounded QR modules, rounded finder
 * patterns and the YouTube Unchanged app icon in the middle.
 */

import qrcode from 'qrcode-generator';

const LOGO_DATA_URL = 'data:image/jpeg;base64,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';

let logoImage = null;
try {
    if (typeof Image !== 'undefined') {
        const img = new Image();
        img.onload = function () { logoImage = img; };
        img.src = LOGO_DATA_URL;
        if (img.complete && img.naturalWidth) logoImage = img;
    }
} catch (e) { }

function roundRect(ctx, x, y, w, h, r) {
    let radius = r;
    if (radius > w / 2) radius = w / 2;
    if (radius > h / 2) radius = h / 2;
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
}

function drawFallbackLogo(ctx, x, y, w, h) {
    const grad = ctx.createLinearGradient(x, y, x + w, y + h);
    grad.addColorStop(0, '#7b2cbf');
    grad.addColorStop(0.55, '#d61f7f');
    grad.addColorStop(1, '#ff2d8d');
    ctx.fillStyle = grad;
    roundRect(ctx, x, y, w, h, w * 0.24);
    ctx.fill();
    ctx.fillStyle = '#0a0614';
    ctx.beginPath();
    ctx.moveTo(x + w * 0.42, y + h * 0.31);
    ctx.lineTo(x + w * 0.42, y + h * 0.69);
    ctx.lineTo(x + w * 0.70, y + h * 0.50);
    ctx.closePath();
    ctx.fill();
}

function drawLogo(ctx, cx, cy, badge) {
    // White separation badge so the icon never blends into QR modules.
    ctx.fillStyle = '#ffffff';
    roundRect(ctx, cx - badge / 2, cy - badge / 2, badge, badge, badge * 0.28);
    ctx.fill();

    const logoSize = badge * 0.82;
    const lx = cx - logoSize / 2;
    const ly = cy - logoSize / 2;
    if (logoImage && logoImage.complete && logoImage.naturalWidth) {
        ctx.save();
        roundRect(ctx, lx, ly, logoSize, logoSize, logoSize * 0.24);
        ctx.clip();
        ctx.drawImage(logoImage, lx, ly, logoSize, logoSize);
        ctx.restore();
    } else {
        drawFallbackLogo(ctx, lx, ly, logoSize, logoSize);
    }
}

export function renderStyledQr(text) {
    try {
        const qr = qrcode(0, 'H');
        qr.addData(text);
        qr.make();
        const count = qr.getModuleCount();
        const size = 1024;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) return '';

        const dark = '#0b0b14';
        const white = '#ffffff';

        // Rounded white card (transparent corners let the TV modal background show).
        ctx.fillStyle = white;
        roundRect(ctx, 0, 0, size, size, size * 0.105);
        ctx.fill();

        // Quiet zone around the code; also acts as the card's padding.
        const pad = size * 0.085;
        const qrSize = size - pad * 2;
        const cell = qrSize / count;

        const inFinderZone = function (r, c) {
            return (r < 8 && c < 8) || (r < 8 && c >= count - 8) || (r >= count - 8 && c < 8);
        };

        const drawFinder = function (r0, c0) {
            const x = pad + c0 * cell;
            const y = pad + r0 * cell;
            const f = 7 * cell;
            ctx.fillStyle = dark;
            roundRect(ctx, x, y, f, f, f * 0.20);
            ctx.fill();
            ctx.fillStyle = white;
            roundRect(ctx, x + cell, y + cell, 5 * cell, 5 * cell, 4 * cell * 0.20);
            ctx.fill();
            ctx.fillStyle = dark;
            roundRect(ctx, x + 2 * cell, y + 2 * cell, 3 * cell, 3 * cell, 3 * cell * 0.24);
            ctx.fill();
        };

        // Rounded, slightly overlapping modules give the soft "blob" QR look.
        const modulePad = cell * 0.13;
        const moduleWidth = cell + modulePad * 2;
        ctx.fillStyle = dark;
        for (let r = 0; r < count; r++) {
            for (let c = 0; c < count; c++) {
                if (!qr.isDark(r, c)) continue;
                if (inFinderZone(r, c)) continue;
                const x = pad + c * cell;
                const y = pad + r * cell;
                roundRect(ctx, x - modulePad, y - modulePad, moduleWidth, moduleWidth, moduleWidth / 2);
                ctx.fill();
            }
        }

        drawFinder(0, 0);
        drawFinder(0, count - 7);
        drawFinder(count - 7, 0);

        drawLogo(ctx, size / 2, size / 2, qrSize * 0.242);

        return canvas.toDataURL('image/png');
    } catch (e) {
        return '';
    }
}
