import { Logger } from '../utils/logger.js';

const logger = new Logger('ConfigureTemplate');

function escapeHtmlAttr(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

export const configureTemplate = (manifest: any, apiKey: string = '') => {
    const logo = manifest.logo || '';
    const configKey = manifest.config?.[0]?.key || 'apiKey';
    const inicialApiKey = escapeHtmlAttr((apiKey || '').trim());

    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
    <meta charset="utf-8">
    <meta name="referrer" content="no-referrer">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>${manifest.name}</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;700&display=swap" rel="stylesheet">
    <style>
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

        :root {
            --bg: #09090b;
            --surface: rgba(20, 20, 25, 0.82);
            --surface2: rgba(255, 255, 255, 0.035);
            --surface2-hover: rgba(255, 255, 255, 0.065);
            --border: rgba(255, 255, 255, 0.08);
            --border-bright: rgba(255, 255, 255, 0.16);
            --accent: #7c3aed;
            --accent-light: #9333ea;
            --accent-glow: rgba(124, 58, 237, 0.25);
            --text: #f4f4f6;
            --muted: #9494a3;
            --success: #22c55e;
            --warning: #f59e0b;
            --radius: 16px;
            --radius-sm: 10px;
        }

        html, body {
            min-height: 100%;
            background: var(--bg);
            color: var(--text);
            font-family: 'Inter', system-ui, -apple-system, sans-serif;
            -webkit-font-smoothing: antialiased;
        }

        body {
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px 12px;
            position: relative;
            overflow-x: hidden;
        }

        /* Ambient Orbs + Subtle Grid */
        body::before {
            content: '';
            position: fixed;
            inset: 0;
            background:
                radial-gradient(circle at 20% 15%, rgba(124, 58, 237, 0.16), transparent 42%),
                radial-gradient(circle at 85% 85%, rgba(168, 85, 247, 0.12), transparent 45%),
                linear-gradient(rgba(255, 255, 255, 0.02) 1px, transparent 1px),
                linear-gradient(90deg, rgba(255, 255, 255, 0.02) 1px, transparent 1px);
            background-size: 100% 100%, 100% 100%, 36px 36px, 36px 36px;
            pointer-events: none;
            z-index: 0;
        }

        .card {
            position: relative;
            z-index: 1;
            width: 100%;
            max-width: 430px;
            background: var(--surface);
            backdrop-filter: blur(20px);
            -webkit-backdrop-filter: blur(20px);
            border: 1px solid var(--border);
            border-radius: 22px;
            overflow: hidden;
            box-shadow:
                inset 0 1px 0 rgba(255, 255, 255, 0.09),
                0 24px 64px rgba(0, 0, 0, 0.65),
                0 0 80px rgba(124, 58, 237, 0.15);
            animation: cardEnter 0.4s cubic-bezier(0.16, 1, 0.3, 1);
        }

        @keyframes cardEnter {
            from { opacity: 0; transform: translateY(10px) scale(0.985); }
            to { opacity: 1; transform: translateY(0) scale(1); }
        }

        .card::before {
            content: '';
            display: block;
            height: 2px;
            background: linear-gradient(90deg, transparent, #8b5cf6, #c084fc, #8b5cf6, transparent);
            background-size: 200% 100%;
            animation: shimmer 4s linear infinite;
        }
        @keyframes shimmer {
            0% { background-position: 200% 0; }
            100% { background-position: -200% 0; }
        }

        .card-body {
            padding: 22px 20px 20px;
            display: flex;
            flex-direction: column;
        }

        /* ── Header ── */
        .header {
            display: flex;
            align-items: center;
            gap: 14px;
            margin-bottom: 16px;
        }

        .logo-wrap {
            width: 52px;
            height: 52px;
            flex-shrink: 0;
            border-radius: 15px;
            background: linear-gradient(145deg, rgba(124, 58, 237, 0.35), rgba(30, 10, 60, 0.9));
            border: 1px solid rgba(168, 85, 247, 0.45);
            display: flex;
            align-items: center;
            justify-content: center;
            box-shadow: 0 8px 20px rgba(124, 58, 237, 0.25), inset 0 1px 0 rgba(255,255,255,0.15);
            overflow: hidden;
        }
        .logo-wrap img { width: 100%; height: 100%; object-fit: contain; }
        .logo-wrap .icon-fallback { width: 28px; height: 28px; fill: #c084fc; }

        .header-text { flex: 1; min-width: 0; }
        .title-row {
            display: flex;
            align-items: baseline;
            gap: 7px;
        }
        .addon-name {
            font-size: 19px;
            font-weight: 800;
            letter-spacing: -0.4px;
            background: linear-gradient(180deg, #ffffff 0%, #d4d4d8 100%);
            -webkit-background-clip: text;
            -webkit-text-fill-color: transparent;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .addon-version {
            font-family: 'JetBrains Mono', monospace;
            font-size: 10.5px;
            color: var(--muted);
            background: rgba(255, 255, 255, 0.05);
            border: 1px solid var(--border);
            padding: 1px 6px;
            border-radius: 6px;
            flex-shrink: 0;
        }

        .chips {
            display: flex;
            flex-wrap: wrap;
            gap: 5px;
            margin-top: 7px;
        }
        .chip {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 2.5px 8px;
            border-radius: 999px;
            background: rgba(255, 255, 255, 0.04);
            border: 1px solid rgba(255, 255, 255, 0.07);
            font-size: 10.5px;
            font-weight: 500;
            color: #b4b4c0;
        }
        .chip-dot {
            width: 5px;
            height: 5px;
            border-radius: 50%;
            background: #a855f7;
            box-shadow: 0 0 6px #a855f7;
            flex-shrink: 0;
        }

        .divider {
            border: none;
            height: 1px;
            background: linear-gradient(90deg, transparent, rgba(255,255,255,0.09), transparent);
            margin: 0 0 14px;
        }

        .section-label {
            font-size: 10.5px;
            font-weight: 700;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            color: var(--muted);
            margin-bottom: 8px;
        }

        /* ── Instâncias ── */
        .instance-links {
            display: grid;
            grid-template-columns: repeat(2, 1fr);
            gap: 8px;
            margin-bottom: 12px;
        }
        .instance-btn {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            padding: 10px 12px;
            background: var(--surface2);
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            color: var(--text);
            font-size: 12.5px;
            font-weight: 600;
            text-decoration: none;
            transition: all 0.2s ease;
        }
        .instance-btn:hover {
            background: var(--surface2-hover);
            transform: translateY(-1px);
        }
        .instance-icon { font-size: 14px; line-height: 1; }
        .instance-btn--vercel:hover { border-color: rgba(255, 255, 255, 0.3); box-shadow: 0 4px 14px rgba(255,255,255,0.06); }
        .instance-btn--render:hover { border-color: rgba(34, 197, 94, 0.4); box-shadow: 0 4px 14px rgba(34,197,94,0.12); }

        /* ── TorBox Promo Card ── */
        .torbox-wrap { margin-bottom: 10px; }
        .torbox-btn {
            position: relative;
            display: flex;
            flex-direction: column;
            gap: 10px;
            width: 100%;
            padding: 14px;
            background: linear-gradient(145deg, rgba(124, 58, 237, 0.24) 0%, rgba(88, 28, 135, 0.16) 100%);
            border: 1px solid rgba(168, 85, 247, 0.5);
            border-radius: 14px;
            color: #ede9fe;
            text-decoration: none;
            overflow: hidden;
            transition: all 0.22s ease;
            box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 8px 24px rgba(124, 58, 237, 0.22);
        }
        .torbox-btn::before {
            content: '';
            position: absolute;
            top: -40%; right: -20%;
            width: 180px; height: 180px;
            background: radial-gradient(circle, rgba(192, 132, 252, 0.25), transparent 70%);
            pointer-events: none;
        }
        .torbox-btn:hover {
            border-color: rgba(192, 132, 252, 0.85);
            transform: translateY(-1px);
            box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 12px 30px rgba(124, 58, 237, 0.35);
        }
        .torbox-btn-top {
            position: relative;
            z-index: 1;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
        }
        .torbox-btn-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
        .torbox-icon-box {
            width: 34px; height: 34px;
            border-radius: 9px;
            background: rgba(168, 85, 247, 0.22);
            border: 1px solid rgba(192, 132, 252, 0.35);
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }
        .torbox-icon {
            width: 17px; height: 17px;
            fill: none; stroke: #e9d5ff;
            stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
        }
        .torbox-btn-text { display: flex; flex-direction: column; gap: 2px; text-align: left; min-width: 0; }
        .torbox-btn-title { font-size: 14.5px; font-weight: 700; color: #ffffff; line-height: 1.15; }
        .torbox-btn-sub { font-size: 11px; color: #c4b5fd; }
        .offer-badge {
            display: inline-flex;
            align-items: center;
            background: linear-gradient(135deg, #22c55e, #16a34a);
            color: #03220f;
            border-radius: 999px;
            padding: 4px 10px;
            font-size: 10.5px;
            font-weight: 800;
            white-space: nowrap;
            flex-shrink: 0;
            box-shadow: 0 4px 12px rgba(34, 197, 94, 0.3);
        }

        /* Bloco Cupom SIGMA30 + Bônus */
        .torbox-perks {
            position: relative;
            z-index: 1;
            display: flex;
            flex-direction: column;
            gap: 6px;
        }
        .coupon-banner {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 8px 10px;
            background: rgba(10, 10, 14, 0.45);
            border: 1px dashed rgba(192, 132, 252, 0.45);
            border-radius: 9px;
        }
        .coupon-info {
            display: flex;
            flex-direction: column;
            gap: 1px;
            text-align: left;
            font-size: 11px;
            color: #e9d5ff;
            line-height: 1.3;
        }
        .coupon-info strong { color: #ffffff; font-weight: 700; }
        .coupon-code-wrap {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            background: rgba(168, 85, 247, 0.22);
            border: 1px solid rgba(192, 132, 252, 0.5);
            padding: 4px 8px;
            border-radius: 7px;
            flex-shrink: 0;
            transition: background 0.15s, border-color 0.15s;
        }
        .coupon-code-wrap:hover {
            background: rgba(168, 85, 247, 0.38);
            border-color: #d8b4fe;
        }
        .coupon-code {
            font-family: 'JetBrains Mono', monospace;
            font-size: 11.5px;
            font-weight: 700;
            letter-spacing: 0.06em;
            color: #f3e8ff;
        }
        .coupon-copy-icon {
            width: 13px;
            height: 13px;
            stroke: #d8b4fe;
            fill: none;
            stroke-width: 2;
            stroke-linecap: round;
            stroke-linejoin: round;
        }

        .torbox-bonus {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            padding: 6px 9px;
            background: rgba(34, 197, 94, 0.1);
            border: 1px solid rgba(34, 197, 94, 0.24);
            border-radius: 8px;
            font-size: 11px;
            font-weight: 500;
            color: #86efac;
            line-height: 1.3;
            text-align: center;
        }
        .torbox-bonus strong { color: #bbf7d0; font-weight: 700; }

        /* ── Discord ── */
        .discord-wrap { margin-bottom: 14px; }
        .discord-btn {
            display: flex;
            align-items: center;
            justify-content: space-between;
            width: 100%;
            padding: 10px 13px;
            background: linear-gradient(135deg, rgba(88, 101, 242, 0.15), rgba(88, 101, 242, 0.06));
            border: 1px solid rgba(88, 101, 242, 0.35);
            border-radius: var(--radius-sm);
            color: #c7d2fe;
            text-decoration: none;
            transition: all 0.2s ease;
        }
        .discord-btn:hover {
            background: linear-gradient(135deg, rgba(88, 101, 242, 0.24), rgba(88, 101, 242, 0.12));
            border-color: rgba(129, 140, 248, 0.6);
            transform: translateY(-1px);
        }
        .discord-btn-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
        .discord-icon { width: 17px; height: 17px; fill: #a5b4fc; flex-shrink: 0; }
        .discord-btn-text { display: flex; flex-direction: column; gap: 1px; text-align: left; min-width: 0; }
        .discord-btn-title { font-size: 13px; font-weight: 600; color: #e0e7ff; line-height: 1.2; }
        .discord-btn-sub { font-size: 10.5px; color: #a5b4fc; opacity: 0.9; }
        .discord-online-badge {
            display: none;
            align-items: center;
            gap: 6px;
            background: rgba(0, 0, 0, 0.35);
            border: 1px solid rgba(255, 255, 255, 0.06);
            padding: 3px 8px;
            border-radius: 999px;
            font-size: 10px;
            font-weight: 600;
            color: #c7d2fe;
            white-space: nowrap;
            flex-shrink: 0;
        }
        .discord-online-badge.is-visible { display: inline-flex; }
        .online-indicator {
            width: 7px; height: 7px;
            background-color: #23a55a;
            border-radius: 50%;
            box-shadow: 0 0 8px #23a55a;
            flex: none;
        }

        /* ── API Key ── */
        .input-wrap { position: relative; }
        .input-wrap .key-icon {
            position: absolute;
            left: 12px; top: 50%;
            transform: translateY(-50%);
            width: 15px; height: 15px;
            stroke: var(--muted); fill: none;
            stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
            pointer-events: none;
            transition: stroke 0.2s;
        }
        .api-input {
            width: 100%;
            padding: 11px 64px 11px 36px;
            background: rgba(0, 0, 0, 0.35);
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            color: var(--text);
            font-family: inherit;
            font-size: 13px;
            outline: none;
            transition: all 0.2s ease;
        }
        .api-input:focus {
            border-color: #a855f7;
            background: rgba(0, 0, 0, 0.5);
            box-shadow: 0 0 0 3px var(--accent-glow);
        }
        .input-wrap:focus-within .key-icon { stroke: #c084fc; }
        .api-input::placeholder { color: #6e6e7d; }
        .toggle-vis-btn {
            position: absolute;
            right: 8px; top: 50%;
            transform: translateY(-50%);
            background: rgba(255, 255, 255, 0.06);
            border: 1px solid var(--border);
            border-radius: 7px;
            color: var(--muted);
            font-family: inherit;
            font-size: 10.5px;
            font-weight: 600;
            padding: 4px 8px;
            cursor: pointer;
            transition: all 0.15s ease;
        }
        .toggle-vis-btn:hover {
            color: var(--text);
            border-color: var(--border-bright);
            background: rgba(255, 255, 255, 0.1);
        }

        /* ── Install Button ── */
        .install-btn {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            width: 100%;
            padding: 13px;
            background: linear-gradient(135deg, #8b5cf6 0%, #6d28d9 100%);
            border: 1px solid rgba(192, 132, 252, 0.4);
            border-radius: var(--radius-sm);
            color: #fff;
            font-family: inherit;
            font-size: 13.5px;
            font-weight: 700;
            letter-spacing: 0.01em;
            cursor: pointer;
            text-decoration: none;
            transition: all 0.2s ease;
            box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), 0 6px 20px rgba(109, 40, 217, 0.45);
            margin-top: 12px;
        }
        .install-btn:hover {
            filter: brightness(1.08);
            transform: translateY(-1px);
            box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25), 0 8px 26px rgba(109, 40, 217, 0.6);
        }
        .install-btn:active { transform: translateY(0) scale(0.99); }

        /* ── URL block ── */
        .url-block {
            margin-top: 12px;
            display: none;
            padding-top: 12px;
            border-top: 1px solid var(--border);
        }
        .url-label {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            font-size: 10.5px;
            font-weight: 500;
            color: var(--muted);
            margin-bottom: 6px;
        }
        .enc-badge {
            font-size: 10px;
            font-weight: 600;
            color: #86efac;
        }
        .url-field { display: flex; gap: 6px; }

        input[type="text"].url-input {
            width: 100%;
            padding: 9px 10px;
            flex: 1;
            background: rgba(0, 0, 0, 0.35);
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            font-family: 'JetBrains Mono', monospace;
            font-size: 11px;
            color: #b4b4c0;
            outline: none;
            cursor: pointer;
        }
        .copy-btn {
            flex-shrink: 0;
            padding: 0 13px;
            background: var(--surface2);
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            color: var(--text);
            font-family: inherit;
            font-size: 11.5px;
            font-weight: 600;
            cursor: pointer;
            transition: all 0.18s ease;
            white-space: nowrap;
        }
        .copy-btn:hover { background: var(--surface2-hover); border-color: var(--border-bright); }
        .copy-btn.copied { color: var(--success); border-color: rgba(34, 197, 94, 0.5); background: rgba(34, 197, 94, 0.1); }

        /* ── Toast ── */
        .toast {
            position: fixed;
            bottom: 22px; left: 50%;
            transform: translateX(-50%) translateY(10px);
            background: rgba(24, 24, 30, 0.95);
            backdrop-filter: blur(12px);
            border: 1px solid rgba(168, 85, 247, 0.35);
            border-radius: 10px;
            padding: 10px 16px;
            font-size: 12.5px;
            font-weight: 500;
            color: var(--text);
            box-shadow: 0 10px 30px rgba(0,0,0,0.5);
            opacity: 0;
            transition: opacity 0.2s, transform 0.2s;
            pointer-events: none;
            white-space: nowrap;
            z-index: 99;
        }
        .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

        @media (max-width: 379px) {
            .card-body { padding: 18px 14px 16px; }
            .addon-name { font-size: 17px; }
            .logo-wrap { width: 44px; height: 44px; border-radius: 12px; }
            .discord-online-badge { display: none !important; }
            .coupon-banner { flex-direction: column; align-items: stretch; }
            .coupon-code-wrap { justify-content: center; }
        }
    </style>
</head>
<body>
    <div class="card">
        <div class="card-body">

            <!-- Header -->
            <div class="header">
                <div class="logo-wrap" id="logoWrap">
                    <img src="${logo}" alt="${manifest.name}" id="logoImg"
                         onerror="this.style.display='none';document.getElementById('iconFallback').style.display='block'">
                    <svg id="iconFallback" class="icon-fallback" style="display:none" viewBox="0 0 24 24">
                        <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
                    </svg>
                </div>
                <div class="header-text">
                    <div class="title-row">
                        <div class="addon-name">${manifest.name}</div>
                        <span class="addon-version">v${manifest.version}</span>
                    </div>
                    <div class="chips">
                        <div class="chip"><span class="chip-dot"></span>Filmes</div>
                        <div class="chip"><span class="chip-dot"></span>Séries</div>
                        <div class="chip"><span class="chip-dot"></span>Anime</div>
                        <div class="chip"><span class="chip-dot"></span>PT-BR</div>
                        <div class="chip"><span class="chip-dot"></span>TorBox</div>
                    </div>
                </div>
            </div>

            <hr class="divider">

            <!-- Instâncias -->
            <div class="section-label">Instâncias</div>
            <div class="instance-links">
                <a class="instance-btn instance-btn--vercel"
                   href="https://pjbr2.vercel.app/configure" target="_blank" rel="noopener">
                    <span class="instance-icon">▲</span>
                    <span>Vercel</span>
                </a>
                <a class="instance-btn instance-btn--render"
                   href="https://pjbr.onrender.com" target="_blank" rel="noopener">
                    <span class="instance-icon">☁️</span>
                    <span>Render</span>
                </a>
            </div>

            <!-- TorBox referral + Cupom SIGMA30 -->
            <div class="torbox-wrap">
                <a class="torbox-btn"
                   href="https://torbox.app/subscription?referral=b08bcd10-8df2-44c9-a0ba-4d5bdb62ef96"
                   target="_blank" rel="noopener"
                   aria-label="Assinar TorBox com link de indicação e cupom SIGMA30">
                    <span class="torbox-btn-top">
                        <span class="torbox-btn-left">
                            <span class="torbox-icon-box">
                                <svg viewBox="0 0 24 24" class="torbox-icon">
                                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
                                    <polyline points="15 3 21 3 21 9"/>
                                    <line x1="10" y1="14" x2="21" y2="3"/>
                                </svg>
                            </span>
                            <span class="torbox-btn-text">
                                <span class="torbox-btn-title">Assinar TorBox</span>
                                <span class="torbox-btn-sub">Indicação • Suporte ao ProwJack</span>
                            </span>
                        </span>
                        <span class="offer-badge">30% OFF + Bônus</span>
                    </span>

                    <div class="torbox-perks">
                        <div class="coupon-banner">
                            <span class="coupon-info">
                                <span>🔥 <strong>30% OFF</strong> no plano anual</span>
                                <span>Aplique o cupom no checkout:</span>
                            </span>
                            <span class="coupon-code-wrap" onclick="copyCoupon(event)" title="Clique para copiar o cupom SIGMA30" role="button" tabindex="0">
                                <span class="coupon-code">SIGMA30</span>
                                <svg class="coupon-copy-icon" viewBox="0 0 24 24">
                                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
                                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
                                </svg>
                            </span>
                        </div>

                        <div class="torbox-bonus">
                            🎁 +7 dias/mês pelo link (<strong>84 dias grátis</strong> no anual)
                        </div>
                    </div>
                </a>
            </div>

            <!-- Discord -->
            <div class="discord-wrap">
                <a class="discord-btn"
                   href="https://discord.gg/E6YBrhPMf"
                   target="_blank" rel="noopener noreferrer"
                   aria-label="Entrar no Discord da comunidade">
                    <span class="discord-btn-left">
                        <svg viewBox="0 0 24 24" class="discord-icon" aria-hidden="true">
                            <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/>
                        </svg>
                        <span class="discord-btn-text">
                            <span class="discord-btn-title">Entrar no Discord</span>
                            <span class="discord-btn-sub">Comunidade StreamVio • Suporte e Novidades</span>
                        </span>
                    </span>
                    <span class="discord-online-badge" id="discordOnlineBadge">
                        <span class="online-indicator"></span>
                        <span class="online-val" id="discordOnlineVal">online</span>
                    </span>
                </a>
            </div>

            <hr class="divider">

            <!-- API Key -->
            <div class="section-label">Configuração</div>
            <div class="input-wrap">
                <svg class="key-icon" viewBox="0 0 24 24">
                    <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>
                </svg>
                <input type="password"
                       class="api-input"
                       id="${configKey}"
                       name="${configKey}"
                       placeholder="Cole sua chave de API do TorBox"
                       value="${inicialApiKey}"
                       autocomplete="off"
                       spellcheck="false">
                <button type="button" class="toggle-vis-btn" id="toggleVisBtn" onclick="toggleApiKeyVisibility()">Mostrar</button>
            </div>

            <!-- Install -->
            <a id="installLink" class="install-btn" href="#">Instalar no Stremio</a>

            <!-- Manifest URL -->
            <div class="url-block" id="urlBlock">
                <div class="url-label">
                    <span>URL do manifest (AIOStreams / uso manual)</span>
                    <span class="enc-badge">🔒 Criptografada</span>
                </div>
                <div class="url-field">
                    <input type="text" class="url-input" id="directUrl" readonly
                           onclick="this.select()" title="Clique para selecionar">
                    <button class="copy-btn" id="copyBtn" onclick="copyUrl()">Copiar</button>
                </div>
            </div>

        </div>
    </div>

    <div class="toast" id="toast"></div>

    <script>
        const apiKeyInput  = document.getElementById('${configKey}');
        const toggleVisBtn = document.getElementById('toggleVisBtn');
        const installLink  = document.getElementById('installLink');
        const directUrl    = document.getElementById('directUrl');
        const urlBlock     = document.getElementById('urlBlock');
        const copyBtn      = document.getElementById('copyBtn');
        const toast        = document.getElementById('toast');

        let debounceTimer = null;

        function toggleApiKeyVisibility() {
            const isHidden = apiKeyInput.type === 'password';
            apiKeyInput.type = isHidden ? 'text' : 'password';
            toggleVisBtn.textContent = isHidden ? 'Ocultar' : 'Mostrar';
        }

        function copyCoupon(e) {
            e.preventDefault();
            e.stopPropagation();
            const code = 'SIGMA30';
            if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(code).catch(() => {});
            } else {
                const tmp = document.createElement('input');
                tmp.value = code;
                document.body.appendChild(tmp);
                tmp.select();
                document.execCommand('copy');
                document.body.removeChild(tmp);
            }
            showToast('Cupom SIGMA30 copiado! (30% OFF no plano anual)');
        }

        async function updateLink() {
            const apiKey = apiKeyInput.value.trim();
            const base = window.location.protocol + '//' + window.location.host;

            if (!apiKey || apiKey.length < 10) {
                installLink.href = '#';
                urlBlock.style.display = 'none';
                return;
            }

            try {
                const resp = await fetch('/api/config/encrypt', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ apiKey })
                });
                const data = await resp.json();
                if (!data.success || !data.token) throw new Error(data.error || 'Erro ao gerar URL criptografada');

                const path = data.manifestPath || ('/c/' + data.token + '/manifest.json');
                installLink.href = 'stremio://' + window.location.host + path;
                directUrl.value  = base + path;
                urlBlock.style.display = 'block';
            } catch (err) {
                installLink.href = '#';
                urlBlock.style.display = 'none';
                showToast(err.message || 'API Key inválida.');
            }
        }

        function scheduleUpdate() {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(updateLink, 250);
        }

        function copyUrl() {
            const val = directUrl.value;
            if (!val) return;

            const done = () => {
                copyBtn.textContent = 'Copiado!';
                copyBtn.classList.add('copied');
                setTimeout(() => { copyBtn.textContent = 'Copiar'; copyBtn.classList.remove('copied'); }, 2000);
            };
            const fallback = () => {
                try {
                    directUrl.select();
                    document.execCommand('copy');
                    done();
                } catch {
                    directUrl.select();
                    showToast('Selecione a URL e copie manualmente.');
                }
            };

            if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(val).then(done).catch(fallback);
            } else {
                fallback();
            }
        }

        function showToast(msg) {
            toast.textContent = msg;
            toast.classList.add('show');
            setTimeout(() => toast.classList.remove('show'), 2600);
        }

        installLink.addEventListener('click', e => {
            if (!apiKeyInput.value.trim() || installLink.getAttribute('href') === '#') {
                e.preventDefault();
                showToast('Insira sua API Key do TorBox.');
            }
        });

        apiKeyInput.addEventListener('input', scheduleUpdate);
        apiKeyInput.addEventListener('paste', () => setTimeout(scheduleUpdate, 100));

        if (apiKeyInput.value.trim().length >= 10) {
            updateLink();
        }

        // Discord: presença online via widget público, com cache de 3 min.
        (function initDiscordOnline() {
            const badge = document.getElementById('discordOnlineBadge');
            const val = document.getElementById('discordOnlineVal');
            if (!badge || !val) return;

            const SERVER_ID = '1539847210143981619';
            const CACHE_KEY = 'pjbr_discord_online_v1';
            const CACHE_TTL_MS = 3 * 60 * 1000;

            function applyCount(count) {
                if (typeof count !== 'number') return;
                val.textContent = count + ' online';
                badge.classList.add('is-visible');
            }

            try {
                const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null');
                if (cached && typeof cached.count === 'number') {
                    applyCount(cached.count);
                    if (Date.now() - cached.ts < CACHE_TTL_MS) return;
                }
            } catch (_) {}

            fetch('https://discord.com/api/guilds/' + SERVER_ID + '/widget.json')
                .then(res => res.ok ? res.json() : null)
                .then(data => {
                    if (!data || typeof data.presence_count !== 'number') return;
                    applyCount(data.presence_count);
                    try {
                        sessionStorage.setItem(CACHE_KEY, JSON.stringify({
                            count: data.presence_count,
                            ts: Date.now()
                        }));
                    } catch (_) {}
                })
                .catch(() => {});
        })();
    </script>
</body>
</html>`;
};

logger.info('ConfigureTemplate ProwJack carregado - UI glassmorphism + cupom SIGMA30');
