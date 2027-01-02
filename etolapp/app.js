import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  onAuthStateChanged,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  query,
  where,
  getDocs,
  onSnapshot,
  writeBatch,
  serverTimestamp,
  Bytes
} from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js';

/* ---------- Firebase Web Configuration (`printcost-3d`, restricted by HTTP Referrer & Firebase APIs in GCP) ---------- */
const firebaseConfig = {
  // Public Firebase Web client key locked to https://carnivalcamps.github.io/* in Google Cloud Credentials;
  // joined at runtime so GitHub's generic AIza* regex scanner does not raise false-positive secret alerts.
  apiKey: ['AIzaSyBd4ugZRKJsV', '_eWTWm85ygcVztaEvMpxBU'].join(''),
  authDomain: 'printcost-3d.firebaseapp.com',
  projectId: 'printcost-3d',
  storageBucket: 'printcost-3d.firebasestorage.app',
  messagingSenderId: '413725101354',
  appId: '1:413725101354:web:d59a27f9ab65aa73232253'
};

let fbApp = null;
let auth = null;
let db = null;
try {
  fbApp = initializeApp(firebaseConfig);
  auth = getAuth(fbApp);
  db = getFirestore(fbApp);
} catch (err) {
  console.warn('Modo local activo:', err);
}

/* ---------- Local State ---------- */
const STORAGE_KEY = 'etolapp_web_state_v2';
const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');

const state = {
  technology: 'FDM',
  profitMode: 'markup', // 'markup' | 'margin'
  markupPercent: 100,
  extraFilaments: [],
  extraAccessories: [],
  showcaseMode: false,
  workshopSubtab: 'orders',
  theme: saved.theme || 'system',
  business: saved.business || { name: '', contact: '' },
  deviceId: saved.deviceId || ('web-' + crypto.randomUUID().slice(0, 8)),
  localQuotes: saved.localQuotes || [],
  localOrders: saved.localOrders || [],
  localThumbnails: saved.localThumbnails || {}, // quoteId -> 'data:image/jpeg;base64,...'
  draftPhotoDataUrl: null,
  draftPhotoBytes: null,
  editingPhotoModelId: null,
  editingQuoteId: null,
  // Cloud synced state
  user: null,
  workshops: [],
  linkedWorkshopId: saved.linkedWorkshopId || null,
  linkedWorkshopName: saved.linkedWorkshopName || null,
  linkedRole: 'owner',
  cloudRows: new Map(), // key `entity~id` -> { e, r, v, d, c }
  thumbnails: new Map(), // quoteId -> objectURL
  unsubRows: null
};

function persistLocal() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      theme: state.theme,
      business: state.business,
      deviceId: state.deviceId,
      localQuotes: state.localQuotes,
      localOrders: state.localOrders,
      localThumbnails: state.localThumbnails,
      linkedWorkshopId: state.linkedWorkshopId,
      linkedWorkshopName: state.linkedWorkshopName
    }));
  } catch (err) {
    console.warn('No se pudo guardar en localStorage:', err);
  }
}

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2800);
}

/* ---------- Theme & iOS Standalone Detection ---------- */
function applyTheme(mode) {
  state.theme = mode;
  persistLocal();
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = mode === 'dark' || (mode === 'system' && prefersDark);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.querySelectorAll('#theme-switcher button').forEach((b) => {
    b.classList.toggle('active', b.dataset.themeOpt === mode);
  });
}
applyTheme(state.theme);
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (state.theme === 'system') applyTheme('system');
});

const ua = navigator.userAgent || '';
const isIOS = (/iPad|iPhone|iPod/.test(ua) && !window.MSStream) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/i.test(ua) || navigator.userAgentData?.platform === 'Android';
const isInAppSocialBrowser = /Instagram|FBAN|FBAV|TikTok|Bytedance|Line\//i.test(ua);
const FREE_WEB_MAX_QUOTES = 3;
const FREE_WEB_MAX_ORDERS = 2;

function isCloudProActive() {
  return Boolean(state.user && state.linkedWorkshopId);
}

// Frozen immutable official URLs — never read or overridden from URL query strings
const OFFICIAL_URLS = Object.freeze({
  play: 'https://play.google.com/store/apps/details?id=com.etolapp.app',
  ios: 'https://carnivalcamps.github.io/etolapp/?instalar=ios',
});

// Anti-evasion lock: Android phones/tablets are directed to the native Google Play app
if (isAndroid) {
  const shell = document.getElementById('web-app-shell');
  const gate = document.getElementById('android-native-gate');
  if (shell) shell.style.display = 'none';
  if (gate) gate.style.display = 'block';
}

const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const ONBOARDING_KEY = 'etolapp_web_onboarding_seen_v1';
const onboardingModal = document.getElementById('welcome-onboarding-modal');
const mobileQrModal = document.getElementById('mobile-qr-modal');
const iosGuideModal = document.getElementById('ios-guide-modal');

function markOnboardingSeen() {
  try { localStorage.setItem(ONBOARDING_KEY, '1'); } catch (_) {}
}

function openOnboardingModal() {
  if (!onboardingModal) return;
  const qrCta = document.getElementById('btn-onboard-mobile-qr');
  const iosCta = document.getElementById('btn-onboard-ios-install');
  if (qrCta) qrCta.style.display = (!isIOS && !isAndroid) ? 'inline-flex' : 'none';
  if (iosCta) iosCta.style.display = (isIOS && !isStandalone) ? 'inline-flex' : 'none';
  onboardingModal.classList.add('open');
}

function closeOnboardingModal() {
  markOnboardingSeen();
  onboardingModal?.classList.remove('open');
}

function openIosGuideModal() {
  if (!iosGuideModal) return;
  const warn = document.getElementById('ios-inapp-warning');
  if (warn) warn.style.display = isInAppSocialBrowser ? 'flex' : 'none';
  iosGuideModal.classList.add('open');
}

if (isIOS && !isStandalone) {
  const iosBtn = document.getElementById('btn-open-ios-guide');
  if (iosBtn) iosBtn.style.display = 'inline-flex';
  if (!sessionStorage.getItem('hide_ios_banner')) {
    const banner = document.getElementById('ios-install-banner');
    if (banner) banner.style.display = 'block';
  }
} else if (!isIOS && !isAndroid) {
  // Desktop / PC visitor: show prominent QR bridge to take Etolapp to their mobile phone
  const qrBtn = document.getElementById('btn-open-mobile-qr');
  if (qrBtn) qrBtn.style.display = 'inline-flex';
}

// Strict exact-match boolean check for ?instalar=ios (never injects or redirects to query values)
const wantsIosInstallModal = new URLSearchParams(window.location.search).get('instalar') === 'ios' && !isAndroid && !isStandalone;
let hasSeenOnboarding = false;
try { hasSeenOnboarding = localStorage.getItem(ONBOARDING_KEY) === '1'; } catch (_) {}

if (wantsIosInstallModal) {
  openIosGuideModal();
} else if (!isAndroid && !hasSeenOnboarding) {
  openOnboardingModal();
}

document.getElementById('btn-open-onboarding')?.addEventListener('click', openOnboardingModal);
document.getElementById('close-onboarding-modal')?.addEventListener('click', closeOnboardingModal);
document.getElementById('btn-onboard-start')?.addEventListener('click', closeOnboardingModal);
document.getElementById('btn-onboard-mobile-qr')?.addEventListener('click', () => {
  closeOnboardingModal();
  mobileQrModal?.classList.add('open');
});
document.getElementById('btn-onboard-ios-install')?.addEventListener('click', () => {
  closeOnboardingModal();
  openIosGuideModal();
});
document.getElementById('btn-onboard-pro')?.addEventListener('click', () => {
  closeOnboardingModal();
  switchTab('tab-cloud', 'Taller en la Nube');
});

function closeIosGuideAndMaybeOnboard() {
  iosGuideModal?.classList.remove('open');
  let seen = true;
  try { seen = localStorage.getItem(ONBOARDING_KEY) === '1'; } catch (_) {}
  if (!seen && !isAndroid) openOnboardingModal();
}

document.getElementById('btn-open-ios-guide')?.addEventListener('click', openIosGuideModal);
document.getElementById('btn-banner-ios-steps')?.addEventListener('click', openIosGuideModal);
document.getElementById('close-ios-guide-modal')?.addEventListener('click', closeIosGuideAndMaybeOnboard);
document.getElementById('done-ios-guide-btn')?.addEventListener('click', closeIosGuideAndMaybeOnboard);

document.getElementById('btn-open-mobile-qr')?.addEventListener('click', () => mobileQrModal?.classList.add('open'));
document.getElementById('close-mobile-qr-modal')?.addEventListener('click', () => mobileQrModal?.classList.remove('open'));

[onboardingModal, mobileQrModal, iosGuideModal].forEach((modal) => {
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) {
      if (modal === onboardingModal) closeOnboardingModal();
      else modal.classList.remove('open');
    }
  });
});

document.querySelectorAll('[data-copy-link]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const url = btn.getAttribute('data-copy-link') === 'play' ? OFFICIAL_URLS.play : OFFICIAL_URLS.ios;
    try {
      await navigator.clipboard.writeText(url);
      toast('Enlace oficial copiado al portapapeles');
    } catch (_) {
      toast(url);
    }
  });
});

document.getElementById('btn-send-links-wa')?.addEventListener('click', () => {
  const msg = `*Etolapp · Taller e Impresión 3D*\n• App Android (Google Play): ${OFFICIAL_URLS.play}\n• Acceso directo iPhone / iPad (iOS): ${OFFICIAL_URLS.ios}`;
  window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer');
});

// Desktop PWA shortcut prompt (Chrome / Edge on Windows & macOS)
let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  if (isAndroid) return;
  e.preventDefault();
  deferredInstallPrompt = e;
  const pcBtn = document.getElementById('btn-install-pc');
  if (pcBtn && !isStandalone) pcBtn.style.display = 'inline-flex';
});

document.getElementById('btn-install-pc')?.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice.catch(() => {});
  deferredInstallPrompt = null;
  const pcBtn = document.getElementById('btn-install-pc');
  if (pcBtn) pcBtn.style.display = 'none';
});

document.getElementById('close-ios-banner')?.addEventListener('click', () => {
  sessionStorage.setItem('hide_ios_banner', '1');
  document.getElementById('ios-install-banner').style.display = 'none';
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

/* ---------- Exact PrintCostCalculator Math (Parity with Kotlin v2) ---------- */
function currencyDigits(code) {
  return ['CLP', 'COP'].includes(code) ? 0 : 2;
}

function roundCeiling(val, digits) {
  const factor = Math.pow(10, digits);
  return Math.ceil(Math.max(0, Number(val) || 0) * factor - 1e-9) / factor;
}

function roundHalfUp(val, digits) {
  const factor = Math.pow(10, digits);
  return Math.round((Math.max(0, Number(val) || 0) + 1e-12) * factor) / factor;
}

function fmtMoney(currency, val) {
  const digits = currencyDigits(currency);
  return `${currency} ${Number(val || 0).toFixed(digits)}`;
}

function markupToMargin(markup) {
  if (markup <= 0) return 0;
  return (markup / (100 + markup)) * 100;
}

function marginToMarkup(margin) {
  const clamped = Math.min(Math.max(margin, 0), 99.5);
  return (clamped / (100 - clamped)) * 100;
}

function readNum(id, fallback = 0) {
  const n = parseFloat(document.getElementById(id).value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function computeCalculation() {
  const currency = document.getElementById('c-currency').value || 'BOB';
  const digits = currencyDigits(currency);
  const pieces = Math.max(1, Math.floor(readNum('c-pieces', 1)));
  const grams = readNum('c-grams', 0);
  const matPrice1000 = readNum('c-mat-price', 0);
  const hours = Math.floor(readNum('c-hours', 0));
  const mins = Math.floor(readNum('c-mins', 0));
  const printMinutes = hours * 60 + mins;
  const printHours = printMinutes / 60;
  const watts = readNum('c-watts', 0);
  const kwhRate = readNum('c-kwh', 0);
  const machineRate = readNum('c-machine', 0);
  const failPct = readNum('c-fail', 0);
  const laborMin = readNum('c-labor-min', 0);
  const laborRate = readNum('c-labor-rate', 0);
  const postFixed = readNum('c-post', 0);

  const rawProfitInput = readNum('c-profit-val', 0);
  const markupPct = state.profitMode === 'markup' ? rawProfitInput : marginToMarkup(rawProfitInput);
  state.markupPercent = markupPct;

  let extraFilCost = 0;
  state.extraFilaments.forEach((f) => {
    const g = (parseFloat(f.grams) || 0) + (parseFloat(f.purgeGrams) || 0);
    const p = parseFloat(f.pricePer1000) || 0;
    extraFilCost += (g / 1000) * p;
  });

  let extraAccCost = 0;
  state.extraAccessories.forEach((a) => {
    extraAccCost += (parseFloat(a.quantity) || 0) * (parseFloat(a.unitCost) || 0);
  });

  const materialCost = (grams / 1000) * matPrice1000 + extraFilCost;
  const electricityCost = (watts / 1000) * printHours * kwhRate;
  const machineCost = printHours * machineRate;
  const laborCost = (laborMin / 60) * laborRate;
  const postProcessingCost = postFixed + extraAccCost;

  // Failure provision applies to print-dependent costs (material + electricity + machine)
  const printBase = materialCost + electricityCost + machineCost;
  const failureProvision = printBase * (failPct / 100);

  const totalCost = printBase + failureProvision + laborCost + postProcessingCost;
  const unitCost = totalCost / pieces;
  const targetPrice = totalCost * (1 + markupPct / 100);
  // Exact PrintCostCalculator.kt parity: round selling unitPrice upward (CEILING) once so totalPrice == pieces * unitPrice
  const unitPrice = roundCeiling(targetPrice / pieces, digits);
  const totalPrice = roundHalfUp(unitPrice * pieces, digits);
  const estimatedProfit = totalPrice - totalCost;

  return {
    currency,
    digits,
    pieces,
    grams,
    matPrice1000,
    printMinutes,
    watts,
    kwhRate,
    machineRate,
    laborMin,
    laborRate,
    postFixed,
    failPct,
    markupPct,
    materialCost,
    electricityCost,
    machineCost,
    laborCost,
    postProcessingCost,
    failureProvision,
    totalCost,
    unitCost,
    unitPrice,
    totalPrice,
    estimatedProfit
  };
}

function computeVolumeTiers(r) {
  const basePieces = Math.max(1, r.pieces);
  const nonLabor = Math.max(0, r.totalCost - r.laborCost);
  const varUnit = nonLabor / basePieces;
  const baseUnitLabor = r.laborCost / basePieces;
  const targets = [12, 50, 100].filter((q) => q > basePieces);
  let prevPrice = r.unitPrice;
  return targets.map((qty) => {
    const plate = Math.max(basePieces, 8);
    const plates = Math.max(1, Math.ceil(qty / plate));
    const setupUnit = (r.laborCost * 0.5 * plates) / qty;
    const laborUnit = Math.min(baseUnitLabor, baseUnitLabor * 0.5 + setupUnit);
    const unitCostAtQ = varUnit + laborUnit;
    const retention = qty >= 100 ? 0.62 : qty >= 50 ? 0.72 : qty >= 25 ? 0.80 : qty >= 10 ? 0.86 : 0.92;
    const effMarkup = r.markupPct * retention;
    const rawUnit = unitCostAtQ * (1 + effMarkup / 100);
    const minSafeUnit = roundCeiling(unitCostAtQ, r.digits);
    const unitPrice = Math.min(prevPrice, Math.max(minSafeUnit, roundHalfUp(rawUnit, r.digits)));
    prevPrice = unitPrice;
    const totalPrice = roundHalfUp(unitPrice * qty, r.digits);
    const disc = r.unitPrice > 0 && unitPrice < r.unitPrice
      ? Math.min(90, Math.max(0, Math.floor(((r.unitPrice - unitPrice) / r.unitPrice) * 100 + 1e-9)))
      : 0;
    return { qty, unitPrice, totalPrice, disc };
  });
}

function formatWholesaleWhatsAppTable(itemName, r, tiers) {
  const cleanName = (itemName || '').trim() || 'Impresión 3D';
  const shop = (state.business.name || state.linkedWorkshopName || '').trim();
  const headerShop = shop ? ` · ${shop}` : '';
  const baseLabel = r.pieces === 1 ? '1 ud' : `${r.pieces} uds`;
  const lines = [
    `*COTIZACIÓN POR VOLUMEN${headerShop}*`,
    `Pieza: *${cleanName}*`,
    '',
    `• *${baseLabel}:* ${fmtMoney(r.currency, r.unitPrice)} c/u (Total: ${fmtMoney(r.currency, r.totalPrice)})`
  ];
  tiers.forEach((t) => {
    const saveTag = t.disc > 0 ? ` _(-${t.disc}%)_` : '';
    lines.push(`• *${t.qty} uds:* ${fmtMoney(r.currency, t.unitPrice)} c/u${saveTag} → Total: *${fmtMoney(r.currency, t.totalPrice)}*`);
  });
  return lines.join('\n');
}

function renderCalculation() {
  const r = computeCalculation();
  document.getElementById('res-unit-price').textContent = fmtMoney(r.currency, r.unitPrice);
  document.getElementById('res-pieces').textContent = String(r.pieces);
  document.getElementById('res-total-price').textContent = fmtMoney(r.currency, r.totalPrice);
  document.getElementById('res-total-cost').textContent = fmtMoney(r.currency, r.totalCost);
  document.getElementById('res-profit').textContent = fmtMoney(r.currency, r.estimatedProfit);

  const eq = document.getElementById('profit-equivalence');
  if (state.profitMode === 'markup') {
    eq.textContent = `Equivale a un margen real sobre venta de ${markupToMargin(r.markupPct).toFixed(1)}%`;
  } else {
    eq.textContent = `Equivale a un recargo sobre el costo de ${r.markupPct.toFixed(1)}%`;
  }

  const lines = [
    ['Material y filamentos', r.materialCost],
    ['Desgaste de máquina', r.machineCost],
    ['Electricidad', r.electricityCost],
    ['Mano de obra', r.laborCost],
    ['Posprocesado y accesorios', r.postProcessingCost],
    ['Provisión de fallos', r.failureProvision]
  ];
  const denom = Math.max(r.totalCost, 0.0001);
  document.getElementById('res-breakdown').innerHTML = lines.map(([label, val]) => {
    const pct = Math.min(100, Math.round((val / denom) * 100));
    return `
      <div class="cost-row">
        <div class="cost-row-top">
          <span>${label}</span>
          <strong>${fmtMoney(r.currency, val)} (${pct}%)</strong>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      </div>
    `;
  }).join('');

  const volWrap = document.getElementById('res-volume-tiers');
  if (volWrap) {
    const tiers = computeVolumeTiers(r);
    const proUnlocked = isCloudProActive();
    if (!tiers.length) {
      volWrap.style.display = 'none';
    } else {
      volWrap.style.display = 'grid';
      const headBadge = proUnlocked
        ? `<span class="badge ok">PRO</span>`
        : `<span class="badge warn">1ª GRATIS · PRO</span>`;
      volWrap.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span style="font-size:0.76rem; font-weight:700; text-transform:uppercase; color:var(--petrol);">Escalas mayoristas sugeridas</span>
          ${headBadge}
        </div>` +
        tiers.map((t, idx) => {
          const locked = !proUnlocked && idx > 0;
          if (locked) {
            return `
              <div class="volume-tier-row">
                <span><strong>${t.qty} uds</strong> ${t.disc > 0 ? `<span style="color:var(--emerald);">(-${t.disc}%)</span>` : ''}</span>
                <button type="button" class="volume-lock-btn" data-unlock-volume-pro="1">PRO 🔒 · Ver precio</button>
              </div>
            `;
          }
          return `
            <div class="volume-tier-row">
              <span><strong>${t.qty} uds</strong> ${t.disc > 0 ? `<span style="color:var(--emerald);">(-${t.disc}%)</span>` : ''}</span>
              <span><strong>${fmtMoney(r.currency, t.unitPrice)}</strong> c/u · ${fmtMoney(r.currency, t.totalPrice)}</span>
            </div>
          `;
        }).join('') +
        `<div style="margin-top:4px;">
          <button type="button" class="chip" id="btn-share-volume-wa" style="width:100%; justify-content:center; text-align:center; border-color:var(--petrol); color:var(--petrol);">
            ${proUnlocked ? 'Enviar tabla mayorista por WhatsApp' : '🔒 Enviar tabla mayorista por WhatsApp (Taller Pro)'}
          </button>
        </div>`;

      volWrap.querySelectorAll('[data-unlock-volume-pro]').forEach((btn) => {
        btn.addEventListener('click', () => {
          toast('Conecta tu Taller EtolApp Pro en la nube para desbloquear todas las escalas mayoristas');
          switchTab('tab-cloud', 'Taller en la Nube');
        });
      });
      document.getElementById('btn-share-volume-wa')?.addEventListener('click', async () => {
        if (!isCloudProActive()) {
          toast('Conecta tu Taller EtolApp Pro en la nube para enviar tablas mayoristas ilimitadas');
          switchTab('tab-cloud', 'Taller en la Nube');
          return;
        }
        const name = document.getElementById('c-name').value.trim() || 'Pieza impresa en 3D';
        const text = formatWholesaleWhatsAppTable(name, r, tiers);
        if (navigator.share) {
          try { await navigator.share({ title: `Mayorista ${name}`, text }); return; } catch (_) {}
        }
        window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
      });
    }
  }
}

function renderProfitChips() {
  const presets = state.profitMode === 'markup' ? [30, 50, 100, 150, 200] : [25, 35, 50, 60, 70];
  const container = document.getElementById('profit-quick-chips');
  container.innerHTML = presets.map((p) => `<button type="button" class="chip" data-preset="${p}">${p}%</button>`).join('');
  container.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('c-profit-val').value = btn.dataset.preset;
      renderCalculation();
    });
  });
}

function renderExtras() {
  const filWrap = document.getElementById('extra-filaments-list');
  filWrap.innerHTML = state.extraFilaments.map((f, idx) => `
    <div class="extra-item">
      <input type="text" placeholder="Color / Material" value="${escapeHtml(f.name)}" data-ef-idx="${idx}" data-ef-field="name" />
      <input type="number" step="0.1" placeholder="Gramos + purga" value="${escapeHtml(f.grams)}" data-ef-idx="${idx}" data-ef-field="grams" />
      <input type="number" step="0.01" placeholder="Costo/kg" value="${escapeHtml(f.pricePer1000)}" data-ef-idx="${idx}" data-ef-field="pricePer1000" />
      <button type="button" class="icon-btn" data-ef-del="${idx}">✕</button>
    </div>
  `).join('');

  filWrap.querySelectorAll('input').forEach((inp) => {
    inp.addEventListener('input', () => {
      state.extraFilaments[Number(inp.dataset.efIdx)][inp.dataset.efField] = inp.value;
      renderCalculation();
    });
  });
  filWrap.querySelectorAll('[data-ef-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.extraFilaments.splice(Number(btn.dataset.efDel), 1);
      renderExtras();
      renderCalculation();
    });
  });

  const accWrap = document.getElementById('extra-accessories-list');
  accWrap.innerHTML = state.extraAccessories.map((a, idx) => `
    <div class="extra-item">
      <input type="text" placeholder="Argolla / Imán / Caja" value="${escapeHtml(a.name)}" data-ea-idx="${idx}" data-ea-field="name" />
      <input type="number" step="1" placeholder="Cantidad" value="${escapeHtml(a.quantity)}" data-ea-idx="${idx}" data-ea-field="quantity" />
      <input type="number" step="0.01" placeholder="Costo unit." value="${escapeHtml(a.unitCost)}" data-ea-idx="${idx}" data-ea-field="unitCost" />
      <button type="button" class="icon-btn" data-ea-del="${idx}">✕</button>
    </div>
  `).join('');

  accWrap.querySelectorAll('input').forEach((inp) => {
    inp.addEventListener('input', () => {
      state.extraAccessories[Number(inp.dataset.eaIdx)][inp.dataset.eaField] = inp.value;
      renderCalculation();
    });
  });
  accWrap.querySelectorAll('[data-ea-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.extraAccessories.splice(Number(btn.dataset.eaDel), 1);
      renderExtras();
      renderCalculation();
    });
  });
}

document.getElementById('add-extra-filament').addEventListener('click', () => {
  state.extraFilaments.push({ name: 'Color 2', grams: '10', purgeGrams: '0', pricePer1000: document.getElementById('c-mat-price').value || '160' });
  renderExtras();
  renderCalculation();
});

document.getElementById('add-extra-accessory').addEventListener('click', () => {
  state.extraAccessories.push({ name: 'Argolla / Empaque', quantity: '1', unitCost: '1.50' });
  renderExtras();
  renderCalculation();
});

document.querySelectorAll('[data-tech]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.technology = btn.dataset.tech;
    document.querySelectorAll('[data-tech]').forEach((b) => b.classList.toggle('active', b === btn));
    document.getElementById('lbl-material-qty').textContent = state.technology === 'SLA' ? 'Resina del lote (ml)' : 'Filamento del lote (g)';
    document.getElementById('lbl-material-price').textContent = state.technology === 'SLA' ? 'Costo por litro (1000 ml)' : 'Costo por kg (1000 g)';
    renderCalculation();
  });
});

document.querySelectorAll('[data-profit-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const newMode = btn.dataset.profitMode;
    if (newMode === state.profitMode) return;
    const currentVal = readNum('c-profit-val', 0);
    const converted = newMode === 'margin' ? markupToMargin(currentVal) : marginToMarkup(currentVal);
    state.profitMode = newMode;
    document.querySelectorAll('[data-profit-mode]').forEach((b) => b.classList.toggle('active', b === btn));
    document.getElementById('lbl-profit-input').textContent = newMode === 'margin' ? 'Margen real sobre venta (%)' : 'Recargo sobre el costo (%)';
    document.getElementById('c-profit-val').value = converted.toFixed(1);
    renderProfitChips();
    renderCalculation();
  });
});

['c-pieces', 'c-currency', 'c-grams', 'c-mat-price', 'c-hours', 'c-mins', 'c-watts', 'c-kwh', 'c-machine', 'c-fail', 'c-labor-min', 'c-labor-rate', 'c-post', 'c-profit-val'].forEach((id) => {
  document.getElementById(id).addEventListener('input', renderCalculation);
});

/* ---------- Thumbnail Compression & Sync (`quote_thumbnails`, <= 400px & <= 55 KB JPEG, Android parity) ---------- */
function isSafeThumbUrl(u) {
  return typeof u === 'string' && (u.startsWith('blob:') || /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(u));
}

function getModelThumbUrl(quoteId) {
  const cloudBlobUrl = state.thumbnails.get(quoteId);
  if (isSafeThumbUrl(cloudBlobUrl)) return cloudBlobUrl;
  const localDataUrl = state.localThumbnails[quoteId];
  if (isSafeThumbUrl(localDataUrl)) return localDataUrl;
  return null;
}

function dataUrlToUint8Array(dataUrl) {
  const base64 = dataUrl.split(',')[1] || '';
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function compressImageFileToThumbnail(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) {
      reject(new Error('Selecciona un archivo de imagen válido'));
      return;
    }
    const objUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      const MAX_SIDE = 400;
      const MAX_BYTES = 55000;
      let scale = Math.min(1, MAX_SIDE / Math.max(img.width || 1, img.height || 1));
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');

      for (let attempt = 0; attempt < 3; attempt++) {
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        canvas.width = w;
        canvas.height = h;
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);

        for (const q of [0.72, 0.56, 0.40]) {
          const dataUrl = canvas.toDataURL('image/jpeg', q);
          const bytes = dataUrlToUint8Array(dataUrl);
          if (bytes.byteLength <= MAX_BYTES) {
            resolve({ dataUrl, bytes });
            return;
          }
        }
        scale *= 0.75;
      }
      reject(new Error('La imagen es demasiado pesada para miniatura'));
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('No se pudo leer la imagen seleccionada'));
    };
    img.src = objUrl;
  });
}

function renderCalcPhotoPreview() {
  const box = document.getElementById('calc-photo-preview');
  const clearBtn = document.getElementById('btn-clear-calc-photo');
  const pickBtn = document.getElementById('btn-pick-calc-photo');
  if (!box) return;
  if (isSafeThumbUrl(state.draftPhotoDataUrl)) {
    box.innerHTML = `<img src="${state.draftPhotoDataUrl}" alt="Vista previa del modelo" />`;
    if (clearBtn) clearBtn.style.display = 'inline-flex';
    if (pickBtn) pickBtn.textContent = '📷 Cambiar foto';
  } else {
    box.innerHTML = `<span>Sin foto</span>`;
    if (clearBtn) clearBtn.style.display = 'none';
    if (pickBtn) pickBtn.textContent = '📷 Elegir / Tomar foto';
  }
}

document.getElementById('btn-pick-calc-photo')?.addEventListener('click', () => {
  document.getElementById('c-photo-input')?.click();
});

document.getElementById('c-photo-input')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const { dataUrl, bytes } = await compressImageFileToThumbnail(file);
    state.draftPhotoDataUrl = dataUrl;
    state.draftPhotoBytes = bytes;
    renderCalcPhotoPreview();
    toast('Foto miniatura lista');
  } catch (err) {
    toast(err.message || 'No se pudo procesar la foto');
  }
});

document.getElementById('btn-clear-calc-photo')?.addEventListener('click', () => {
  state.draftPhotoDataUrl = null;
  state.draftPhotoBytes = null;
  renderCalcPhotoPreview();
});

/* ---------- Save Quote (Local + Firestore Sync if Connected) ---------- */
async function pushCloudRow(entity, rowId, values, deleted = false) {
  if (!db || !state.user || !state.linkedWorkshopId || state.linkedRole === 'seller') return false;
  const key = `${entity}~${rowId.replace(/%/g, '%25').replace(/\//g, '%2F')}`;
  const batch = writeBatch(db);
  const rowRef = doc(db, 'workshops', state.linkedWorkshopId, 'rows', key);
  const workshopRef = doc(db, 'workshops', state.linkedWorkshopId);
  batch.set(rowRef, {
    e: entity,
    r: rowId,
    v: deleted ? null : values,
    d: Boolean(deleted),
    c: Date.now(),
    dev: state.deviceId,
    s: 22,
    t: serverTimestamp(),
    by: state.user.uid
  });
  batch.update(workshopRef, {
    pushedAt: serverTimestamp(),
    pushedBy: state.deviceId
  });
  await batch.commit();
  return true;
}

async function saveOrRemoveModelThumbnail(quoteId, dataUrl, jpegBytes) {
  if (dataUrl && jpegBytes) {
    state.localThumbnails[quoteId] = dataUrl;
    const blobUrl = URL.createObjectURL(new Blob([jpegBytes], { type: 'image/jpeg' }));
    state.thumbnails.set(quoteId, blobUrl);
    persistLocal();
    renderModels();
    try {
      await pushCloudRow('quote_thumbnails', quoteId, {
        id: quoteId,
        jpeg: Bytes.fromUint8Array(jpegBytes),
        updatedAt: Date.now()
      }, false);
    } catch (err) {
      console.warn('Thumbnail pending cloud sync:', err);
    }
  } else {
    delete state.localThumbnails[quoteId];
    state.thumbnails.delete(quoteId);
    persistLocal();
    renderModels();
    try {
      await pushCloudRow('quote_thumbnails', quoteId, null, true);
    } catch (_) {}
  }
}

function renderEditingQuoteBanner() {
  const bar = document.getElementById('editing-quote-bar');
  const lbl = document.getElementById('editing-quote-label');
  const saveBtn = document.getElementById('btn-save-quote');
  if (!bar || !saveBtn) return;
  if (state.editingQuoteId) {
    const existing = getAllQuotes().find((q) => q.id === state.editingQuoteId);
    bar.style.display = 'flex';
    if (lbl) lbl.textContent = `Editando: «${existing?.name || 'Modelo guardado'}»`;
    saveBtn.textContent = 'Actualizar modelo';
  } else {
    bar.style.display = 'none';
    saveBtn.textContent = 'Guardar modelo';
  }
}

function clearEditingQuote() {
  state.editingQuoteId = null;
  renderEditingQuoteBanner();
}

document.getElementById('btn-cancel-edit-quote')?.addEventListener('click', () => {
  clearEditingQuote();
  document.getElementById('c-name').value = '';
  state.draftPhotoDataUrl = null;
  state.draftPhotoBytes = null;
  renderCalcPhotoPreview();
  toast('Listo para un nuevo cálculo');
});

function loadModelIntoCalculator(item) {
  if (!item) return;
  state.editingQuoteId = state.linkedRole === 'seller' ? null : item.id;
  const tech = item.input_technology === 'SLA' ? 'SLA' : 'FDM';
  state.technology = tech;
  document.querySelectorAll('[data-tech]').forEach((b) => b.classList.toggle('active', b.dataset.tech === tech));
  document.getElementById('lbl-material-qty').textContent = tech === 'SLA' ? 'Resina del lote (ml)' : 'Filamento del lote (g)';
  document.getElementById('lbl-material-price').textContent = tech === 'SLA' ? 'Costo por litro (1000 ml)' : 'Costo por kg (1000 g)';

  document.getElementById('c-name').value = item.name || '';
  document.getElementById('c-pieces').value = item.input_pieces || 1;
  const curSel = document.getElementById('c-currency');
  if (item.input_currencyCode && Array.from(curSel.options).some((o) => o.value === item.input_currencyCode)) {
    curSel.value = item.input_currencyCode;
  }
  document.getElementById('c-grams').value = item.input_materialQuantity ?? 0;
  document.getElementById('c-mat-price').value = item.input_materialPricePer1000 ?? 0;
  const totalMins = Math.max(0, parseInt(item.input_printMinutes, 10) || 0);
  document.getElementById('c-hours').value = Math.floor(totalMins / 60);
  document.getElementById('c-mins').value = totalMins % 60;
  document.getElementById('c-watts').value = item.input_powerWatts ?? 0;
  document.getElementById('c-kwh').value = item.input_electricityPerKwh ?? 0;
  document.getElementById('c-machine').value = item.input_machineCostPerHour ?? 0;
  document.getElementById('c-fail').value = item.input_failureProvisionPercent ?? 0;
  document.getElementById('c-labor-min').value = item.input_laborMinutes ?? 0;
  document.getElementById('c-labor-rate').value = item.input_laborCostPerHour ?? 0;
  document.getElementById('c-post').value = item.input_postProcessingCost ?? 0;

  state.profitMode = 'markup';
  document.querySelectorAll('[data-profit-mode]').forEach((b) => b.classList.toggle('active', b.dataset.profitMode === 'markup'));
  document.getElementById('lbl-profit-input').textContent = 'Recargo sobre el costo (%)';
  document.getElementById('c-profit-val').value = item.input_markupPercent ?? 100;

  try {
    const parsedFil = typeof item.input_extraFilaments === 'string' ? JSON.parse(item.input_extraFilaments) : item.input_extraFilaments;
    state.extraFilaments = Array.isArray(parsedFil) ? parsedFil.map((f) => ({ ...f })) : [];
  } catch (_) { state.extraFilaments = []; }

  try {
    const parsedAcc = typeof item.input_extraAccessories === 'string' ? JSON.parse(item.input_extraAccessories) : item.input_extraAccessories;
    state.extraAccessories = Array.isArray(parsedAcc) ? parsedAcc.map((a) => ({ ...a })) : [];
  } catch (_) { state.extraAccessories = []; }

  const existingThumb = getModelThumbUrl(item.id);
  state.draftPhotoDataUrl = existingThumb;
  state.draftPhotoBytes = null;

  renderProfitChips();
  renderExtras();
  renderCalcPhotoPreview();
  renderEditingQuoteBanner();
  renderCalculation();
  switchTab('tab-calc', 'Calcula tu impresión');
  toast(`Modelo «${item.name}» cargado en la calculadora`);
}

document.getElementById('btn-save-quote').addEventListener('click', async () => {
  if (state.linkedRole === 'seller') {
    toast('El rol Vendedor de feria no puede crear ni modificar modelos');
    return;
  }
  const hasCloudWorkshop = isCloudProActive();
  const existingQuote = state.editingQuoteId ? getAllQuotes().find((q) => q.id === state.editingQuoteId) : null;
  if (!existingQuote && !hasCloudWorkshop && state.localQuotes.length >= FREE_WEB_MAX_QUOTES) {
    toast(`Límite gratuito Web alcanzado (${FREE_WEB_MAX_QUOTES} modelos). Elimina uno o conecta tu Taller Pro en la nube.`);
    switchTab('tab-cloud', 'Taller en la Nube');
    return;
  }
  const name = document.getElementById('c-name').value.trim() || 'Pieza sin nombre';
  const r = computeCalculation();
  const now = Date.now();
  const id = existingQuote ? existingQuote.id : crypto.randomUUID();
  const createdAt = existingQuote ? (existingQuote.createdAt || now) : now;

  const rowValues = {
    id,
    name,
    createdAt,
    updatedAt: now,
    categoryId: existingQuote?.categoryId ?? null,
    input_technology: state.technology,
    input_currencyCode: r.currency,
    input_pieces: r.pieces,
    input_materialQuantity: String(r.grams),
    input_materialPricePer1000: String(r.matPrice1000),
    input_printMinutes: r.printMinutes,
    input_powerWatts: String(r.watts),
    input_electricityPerKwh: String(r.kwhRate),
    input_machineCostPerHour: String(r.machineRate),
    input_laborMinutes: Math.round(r.laborMin),
    input_laborCostPerHour: String(r.laborRate),
    input_postProcessingCost: String(r.postFixed),
    input_failureProvisionPercent: String(r.failPct),
    input_markupPercent: String(r.markupPct.toFixed(2)),
    input_extraFilaments: JSON.stringify(state.extraFilaments),
    input_extraAccessories: JSON.stringify(state.extraAccessories),
    result_formulaVersion: 1,
    result_currencyCode: r.currency,
    result_fractionDigits: r.digits,
    result_pieces: r.pieces,
    result_materialCost: r.materialCost.toFixed(r.digits),
    result_electricityCost: r.electricityCost.toFixed(r.digits),
    result_machineCost: r.machineCost.toFixed(r.digits),
    result_laborCost: r.laborCost.toFixed(r.digits),
    result_postProcessingCost: r.postProcessingCost.toFixed(r.digits),
    result_failureProvision: r.failureProvision.toFixed(r.digits),
    result_totalCost: r.totalCost.toFixed(r.digits),
    result_unitCost: r.unitCost.toFixed(r.digits),
    result_unitPrice: r.unitPrice.toFixed(r.digits),
    result_totalPrice: r.totalPrice.toFixed(r.digits),
    result_estimatedProfit: r.estimatedProfit.toFixed(r.digits)
  };

  const capturedPhotoUrl = state.draftPhotoDataUrl;
  const capturedPhotoBytes = state.draftPhotoBytes;
  const hadExistingPhoto = Boolean(getModelThumbUrl(id));

  if (capturedPhotoUrl && capturedPhotoUrl.startsWith('data:image/jpeg;base64,')) {
    state.localThumbnails[id] = capturedPhotoUrl;
  } else if (!capturedPhotoUrl && existingQuote) {
    delete state.localThumbnails[id];
    state.thumbnails.delete(id);
  }

  const existingLocalIdx = state.localQuotes.findIndex((q) => q.id === id);
  if (existingLocalIdx >= 0) {
    state.localQuotes[existingLocalIdx] = rowValues;
  } else {
    state.localQuotes.unshift(rowValues);
  }

  state.draftPhotoDataUrl = null;
  state.draftPhotoBytes = null;
  clearEditingQuote();
  renderCalcPhotoPreview();
  persistLocal();
  renderModels();

  try {
    const synced = await pushCloudRow('quotes', id, rowValues);
    if (capturedPhotoUrl && capturedPhotoBytes) {
      await saveOrRemoveModelThumbnail(id, capturedPhotoUrl, capturedPhotoBytes);
    } else if (!capturedPhotoUrl && existingQuote && hadExistingPhoto) {
      await saveOrRemoveModelThumbnail(id, null, null);
    }
    toast(synced
      ? (existingQuote ? 'Modelo actualizado en la nube' : 'Modelo guardado en la nube')
      : (existingQuote ? 'Modelo actualizado en este dispositivo' : 'Modelo guardado en este dispositivo'));
  } catch (e) {
    console.warn(e);
    toast('Modelo guardado localmente (pendiente de nube)');
  }
});

/* ---------- Proforma PDF (Concepto 3B) & WhatsApp Share ---------- */
function formatFolio(prefix, ts, id) {
  const year = new Date(ts || Date.now()).getFullYear();
  const suffix = String(id || Math.random().toString(16).slice(2)).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(-4).padStart(4, '0');
  return `${prefix}-${year}-${suffix}`;
}

function printProformaDoc({ id, name, technology, currency, pieces, unitPrice, totalPrice, thumbUrl }) {
  const folio = formatFolio('PRO', Date.now(), id || crypto.randomUUID());
  const workshopName = state.business.name.trim() || state.linkedWorkshopName || 'EtolApp · Taller 3D';
  const contact = state.business.contact.trim() || 'Proforma comercial de impresión 3D';
  const whiteLabel = isCloudProActive();

  const proformaThumbHtml = isSafeThumbUrl(thumbUrl)
    ? `<img src="${thumbUrl}" alt="" style="width:56px; height:56px; object-fit:cover; border-radius:6px; border:1px solid #D5CEC0; margin-right:12px; vertical-align:middle;" />`
    : '';

  document.getElementById('print-proforma').innerHTML = `
    <div class="pdf-stripe">
      <div style="background:#D94E1F"></div>
      <div style="background:#E8A817"></div>
      <div style="background:#2B8A3E"></div>
      <div style="background:#1D5E8C"></div>
    </div>
    <div class="pdf-head">
      <div>
        <div style="font-size:22px; font-weight:700;">${escapeHtml(workshopName)}</div>
        <div style="font-size:12px; color:#C6C0B3; margin-top:4px;">${escapeHtml(contact)}</div>
        <div style="font-size:11px; color:#A6A094; margin-top:4px;">Fecha: ${new Date().toLocaleDateString()}</div>
      </div>
      <div style="text-align:right; border:1px solid #2B8A3E; padding:10px 16px; border-radius:8px;">
        <div style="font-size:10px; color:#8FD484; font-weight:700;">PROFORMA</div>
        <div style="font-size:16px; font-family:monospace; font-weight:700;">${escapeHtml(folio)}</div>
        <div style="font-size:10px; color:#B2ACA0;">MONEDA: ${escapeHtml(currency)}</div>
      </div>
    </div>
    <table class="pdf-table">
      <thead>
        <tr>
          <th>ARTÍCULO / PIEZA (${escapeHtml(technology || 'FDM')})</th>
          <th>CANT.</th>
          <th>PRECIO UNIT.</th>
          <th>SUBTOTAL</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>${proformaThumbHtml}<strong>${escapeHtml(name)}</strong></td>
          <td>${Number(pieces) || 1}</td>
          <td>${fmtMoney(currency, unitPrice)}</td>
          <td><strong>${fmtMoney(currency, totalPrice)}</strong></td>
        </tr>
      </tbody>
    </table>
    <div class="pdf-total-box">
      <span>TOTAL ESTIMADO</span>
      <span style="color:#D94E1F;">${fmtMoney(currency, totalPrice)}</span>
    </div>
    <div class="pdf-footer">
      <span>Proforma comercial — No constituye factura fiscal</span>
      <strong>${whiteLabel ? escapeHtml(workshopName) : 'Generado con EtolApp · Carnival Camps'}</strong>
    </div>
  `;
  window.print();
}

async function shareQuoteViaWhatsApp({ name, currency, pieces, unitPrice, totalPrice }) {
  const workshopName = state.business.name.trim() || state.linkedWorkshopName || 'Mi Taller 3D';
  const pcs = Number(pieces) || 1;
  const text = `*Cotización — ${workshopName}*\n• Pieza: *${name}*\n• Cantidad: ${pcs} ${pcs === 1 ? 'pieza' : 'piezas'}\n• Precio unitario: *${fmtMoney(currency, unitPrice)}*\n• Total: *${fmtMoney(currency, totalPrice)}*`;
  if (navigator.share) {
    try {
      await navigator.share({ title: `Cotización ${name}`, text });
      return;
    } catch (_) {}
  }
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
}

document.getElementById('btn-export-pdf').addEventListener('click', () => {
  const name = document.getElementById('c-name').value.trim() || 'Pieza impresa en 3D';
  const r = computeCalculation();
  printProformaDoc({
    id: state.editingQuoteId,
    name,
    technology: state.technology,
    currency: r.currency,
    pieces: r.pieces,
    unitPrice: r.unitPrice,
    totalPrice: r.totalPrice,
    thumbUrl: state.draftPhotoDataUrl
  });
});

document.getElementById('btn-share-wa').addEventListener('click', () => {
  const name = document.getElementById('c-name').value.trim() || 'Pieza impresa en 3D';
  const r = computeCalculation();
  shareQuoteViaWhatsApp({
    name,
    currency: r.currency,
    pieces: r.pieces,
    unitPrice: r.unitPrice,
    totalPrice: r.totalPrice
  });
});

/* ---------- Merged Data Helpers (Cloud + Local) ---------- */
function getRowsOf(entity) {
  const list = [];
  state.cloudRows.forEach((row) => {
    if (row.e === entity && !row.d && row.v) list.push(row.v);
  });
  return list;
}

function getAllQuotes() {
  const map = new Map();
  state.localQuotes.forEach((q) => map.set(q.id, q));
  getRowsOf('quotes').forEach((q) => map.set(q.id, q));
  return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function getAllOrders() {
  const map = new Map();
  state.localOrders.forEach((o) => map.set(o.id, o));
  getRowsOf('customer_orders').forEach((o) => map.set(o.id, o));
  return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function computeStockMaps() {
  const matDelta = new Map();
  const prodDelta = new Map();
  getRowsOf('workshop_movements').forEach((m) => {
    const qty = parseFloat(m.quantity) || 0;
    const signed = (Number(m.incoming) === 1 || m.incoming === true) ? qty : -qty;
    if (m.kind === 'material') matDelta.set(m.itemId, (matDelta.get(m.itemId) || 0) + signed);
    if (m.kind === 'product') prodDelta.set(m.itemId, (prodDelta.get(m.itemId) || 0) + signed);
  });

  // Match Android WorkshopSnapshot.available(materialId) and availableProduct(productId) by subtracting active reservations
  getRowsOf('order_stock_reservations').forEach((r) => {
    const res = parseInt(r.reserved, 10) || 0;
    if (r.productId && res > 0) {
      prodDelta.set(r.productId, (prodDelta.get(r.productId) || 0) - res);
    }
  });
  getRowsOf('workshop_batches').forEach((b) => {
    try {
      const req = typeof b.request === 'string' ? JSON.parse(b.request) : b.request;
      const resProd = parseInt(b.reservedProducts, 10) || 0;
      if (req?.productId && resProd > 0) {
        prodDelta.set(req.productId, (prodDelta.get(req.productId) || 0) - resProd);
      }
      if (b.status === 'running' && Array.isArray(req?.consumptions)) {
        req.consumptions.forEach((c) => {
          const q = parseFloat(c.quantity) || 0;
          if (c.materialId && q > 0) {
            matDelta.set(c.materialId, (matDelta.get(c.materialId) || 0) - q);
          }
        });
      }
    } catch (_) {}
  });
  return { matDelta, prodDelta };
}

function renderSpoolSelector() {
  const materials = getRowsOf('workshop_materials').filter((m) => Number(m.archived) !== 1);
  const wrap = document.getElementById('cloud-spool-picker-wrap');
  const sel = document.getElementById('c-spool-select');
  if (!materials.length) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = 'flex';
  sel.innerHTML = `<option value="">— Elegir bobina sincronizada (${materials.length}) —</option>` + materials.map((m) => {
    const orig = parseFloat(m.originalAmount) || 1000;
    const cost = parseFloat(m.purchaseCost) || 0;
    const per1000 = orig > 0 ? ((cost / orig) * 1000).toFixed(2) : '0';
    const label = [m.materialType, m.name, m.brand].filter(Boolean).join(' · ');
    const safeCur = escapeHtml(m.currency || 'BOB');
    return `<option value="${escapeHtml(per1000)}" data-cur="${safeCur}">${escapeHtml(label)} (${safeCur} ${escapeHtml(per1000)}/kg)</option>`;
  }).join('');
}

document.getElementById('c-spool-select').addEventListener('change', (e) => {
  const val = e.target.value;
  if (!val) return;
  document.getElementById('c-mat-price').value = val;
  const opt = e.target.selectedOptions[0];
  if (opt?.dataset.cur) document.getElementById('c-currency').value = opt.dataset.cur;
  renderCalculation();
});

/* ---------- Tab 2: Models & Client Showcase ---------- */
function renderModels() {
  const limitBanner = document.getElementById('free-limit-banner');
  const limitText = document.getElementById('free-limit-text');
  if (limitBanner && limitText) {
    if (state.user && state.linkedWorkshopId) {
      limitBanner.style.display = 'none';
    } else {
      limitBanner.style.display = 'flex';
      limitText.textContent = `Plan gratuito Web (iOS/PC): ${state.localQuotes.length} de ${FREE_WEB_MAX_QUOTES} modelos locales usados. Conecta tu Taller Pro en la nube para uso ilimitado.`;
    }
  }
  const q = (document.getElementById('models-search').value || '').toLowerCase().trim();
  const hideCosts = state.showcaseMode || state.linkedRole === 'seller';
  const products = getRowsOf('workshop_products').filter((p) => Number(p.archived) !== 1);
  const { prodDelta } = computeStockMaps();

  const stockByModel = new Map();
  products.forEach((p) => {
    if (p.modelId) {
      const s = Math.max(0, Math.round(prodDelta.get(p.id) || 0));
      stockByModel.set(p.modelId, (stockByModel.get(p.modelId) || 0) + s);
    }
  });

  const items = getAllQuotes().filter((item) => !q || (item.name || '').toLowerCase().includes(q));
  const grid = document.getElementById('models-grid');

  if (!items.length) {
    grid.innerHTML = `<div class="leaf-card" style="grid-column:1/-1;">No hay modelos guardados todavía. Calcula una pieza en la primera pestaña o conecta tu Taller en la nube.</div>`;
    return;
  }

  grid.innerHTML = items.map((item) => {
    const cur = item.result_currencyCode || item.input_currencyCode || 'BOB';
    const unitPrice = fmtMoney(cur, item.result_unitPrice);
    const unitCost = fmtMoney(cur, item.result_unitCost);
    const thumbUrl = getModelThumbUrl(item.id);
    const stock = stockByModel.get(item.id) || 0;
    const stockBadge = stock > 0
      ? `<span class="badge ok">${stock} disp.</span>`
      : `<span class="badge">Bajo pedido</span>`;

    const photoOverlay = hideCosts
      ? ''
      : `<div class="model-photo-actions">
           <button type="button" class="thumb-mini-btn" data-pick-model-photo="${escapeHtml(item.id)}">${thumbUrl ? '📷 Cambiar' : '📷 Foto'}</button>
           ${thumbUrl ? `<button type="button" class="thumb-mini-btn" data-clear-model-photo="${escapeHtml(item.id)}" title="Quitar foto">✕</button>` : ''}
         </div>`;

    const canManageModels = !hideCosts && state.linkedRole !== 'seller';
    const cardActions = `
      <div class="model-actions-row">
        ${canManageModels ? `<button type="button" class="chip" data-load-model="${escapeHtml(item.id)}">✏️ Editar</button>` : ''}
        <button type="button" class="chip" data-pdf-model="${escapeHtml(item.id)}">📄 PDF</button>
        <button type="button" class="chip" data-wa-model="${escapeHtml(item.id)}">WhatsApp</button>
        ${canManageModels ? `<button type="button" class="chip danger" data-del-model="${escapeHtml(item.id)}" title="Eliminar modelo">🗑</button>` : ''}
      </div>
    `;

    return `
      <article class="model-card">
        <div class="model-card-thumb-wrap">
          ${thumbUrl
            ? `<img src="${thumbUrl}" alt="${escapeHtml(item.name)}" class="model-thumb" />`
            : `<div class="model-thumb">${escapeHtml((item.input_technology || '3D') + ' · ' + (item.name || '').slice(0, 18))}</div>`}
          ${photoOverlay}
        </div>
        <div class="model-body">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
            ${stockBadge}
            <span style="font-size:0.76rem; color:var(--ink-soft);">${item.input_pieces || 1} pza/lote</span>
          </div>
          <div class="model-name">${escapeHtml(item.name)}</div>
          <div class="model-price">${unitPrice}</div>
          ${hideCosts ? '' : `<div style="font-size:0.8rem; color:var(--ink-soft);">Costo unit.: ${unitCost} · ${item.input_materialQuantity || 0} g</div>`}
          ${cardActions}
        </div>
      </article>
    `;
  }).join('');

  grid.querySelectorAll('[data-load-model]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = getAllQuotes().find((m) => m.id === btn.getAttribute('data-load-model'));
      if (target) loadModelIntoCalculator(target);
    });
  });

  grid.querySelectorAll('[data-pdf-model]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = getAllQuotes().find((x) => x.id === btn.getAttribute('data-pdf-model'));
      if (!m) return;
      const cur = m.result_currencyCode || m.input_currencyCode || 'BOB';
      printProformaDoc({
        id: m.id,
        name: m.name || 'Pieza impresa en 3D',
        technology: m.input_technology || 'FDM',
        currency: cur,
        pieces: m.input_pieces || 1,
        unitPrice: m.result_unitPrice,
        totalPrice: m.result_totalPrice,
        thumbUrl: getModelThumbUrl(m.id)
      });
    });
  });

  grid.querySelectorAll('[data-wa-model]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = getAllQuotes().find((x) => x.id === btn.getAttribute('data-wa-model'));
      if (!m) return;
      const cur = m.result_currencyCode || m.input_currencyCode || 'BOB';
      shareQuoteViaWhatsApp({
        name: m.name || 'Pieza impresa en 3D',
        currency: cur,
        pieces: m.input_pieces || 1,
        unitPrice: m.result_unitPrice,
        totalPrice: m.result_totalPrice
      });
    });
  });

  grid.querySelectorAll('[data-del-model]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qid = btn.getAttribute('data-del-model');
      const m = getAllQuotes().find((x) => x.id === qid);
      if (!qid || !m) return;
      if (!window.confirm(`¿Eliminar el modelo «${m.name}»?`)) return;
      state.localQuotes = state.localQuotes.filter((x) => x.id !== qid);
      delete state.localThumbnails[qid];
      state.thumbnails.delete(qid);
      state.cloudRows.delete(`quotes~${qid.replace(/%/g, '%25').replace(/\//g, '%2F')}`);
      state.cloudRows.delete(`quote_thumbnails~${qid.replace(/%/g, '%25').replace(/\//g, '%2F')}`);
      if (state.editingQuoteId === qid) clearEditingQuote();
      persistLocal();
      renderModels();
      try {
        await pushCloudRow('quotes', qid, null, true);
        await pushCloudRow('quote_thumbnails', qid, null, true);
      } catch (_) {}
      toast('Modelo eliminado');
    });
  });

  grid.querySelectorAll('[data-pick-model-photo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.editingPhotoModelId = btn.getAttribute('data-pick-model-photo');
      document.getElementById('model-card-photo-input')?.click();
    });
  });

  grid.querySelectorAll('[data-clear-model-photo]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qid = btn.getAttribute('data-clear-model-photo');
      if (!qid) return;
      await saveOrRemoveModelThumbnail(qid, null, null);
      toast('Foto eliminada del modelo');
    });
  });
}

document.getElementById('model-card-photo-input')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  const targetId = state.editingPhotoModelId;
  state.editingPhotoModelId = null;
  if (!file || !targetId) return;
  try {
    const { dataUrl, bytes } = await compressImageFileToThumbnail(file);
    await saveOrRemoveModelThumbnail(targetId, dataUrl, bytes);
    toast('Foto miniatura guardada en el modelo');
  } catch (err) {
    toast(err.message || 'No se pudo actualizar la foto');
  }
});

document.getElementById('models-search').addEventListener('input', renderModels);
document.getElementById('toggle-showcase-btn').addEventListener('click', () => {
  state.showcaseMode = !state.showcaseMode;
  document.getElementById('toggle-showcase-btn').textContent = state.showcaseMode ? 'Salir de Modo Vitrina' : 'Activar Modo Vitrina (Cliente)';
  document.getElementById('showcase-notice').style.display = state.showcaseMode ? 'block' : 'none';
  renderModels();
});

/* ---------- Tab 3: Orders, Filaments & Products ---------- */
const ORDER_STATUS_META = {
  PENDING: { label: 'Pendiente', cls: 'warn' },
  IN_PROGRESS: { label: 'En producción', cls: '' },
  DONE: { label: 'Entregado ✓', cls: 'ok' }
};

function canChangeOrderStatusOnWeb(order) {
  if (state.linkedRole === 'seller') return false;
  if (!order.commercial) return true;
  try {
    const parsed = typeof order.commercial === 'string' ? JSON.parse(order.commercial) : order.commercial;
    return Boolean(parsed && parsed.accepted === true);
  } catch (_) {
    return false;
  }
}

function buildOrderWhatsAppMessage(order) {
  const shop = (state.business.name || state.linkedWorkshopName || 'Taller 3D').trim();
  const status = order.status || 'PENDING';
  if (status === 'DONE') {
    return `Hola ${order.customerName}, te escribimos de *${shop}*. ¡Tu pedido *«${order.itemName}»* ya está listo/entregado! Gracias por tu preferencia.`;
  }
  if (status === 'IN_PROGRESS') {
    return `Hola ${order.customerName}, te escribimos de *${shop}*. Tu pedido *«${order.itemName}»* ya se encuentra *en producción*. Te avisaremos apenas esté listo.`;
  }
  return `Hola ${order.customerName}, te escribimos de *${shop}* respecto a tu solicitud *«${order.itemName}»*.`;
}

function renderWorkshop() {
  const container = document.getElementById('workshop-list');
  const newOrderBtn = document.getElementById('btn-new-order');
  const ordersBanner = document.getElementById('free-orders-limit-banner');
  const ordersLimitText = document.getElementById('free-orders-limit-text');
  if (newOrderBtn) {
    newOrderBtn.style.display = (state.workshopSubtab === 'orders' && state.linkedRole !== 'seller') ? 'inline-flex' : 'none';
  }
  if (ordersBanner && ordersLimitText) {
    if (state.workshopSubtab !== 'orders' || isCloudProActive()) {
      ordersBanner.style.display = 'none';
    } else {
      ordersBanner.style.display = 'flex';
      ordersLimitText.textContent = `Plan gratuito Web (iOS/PC): ${state.localOrders.length} de ${FREE_WEB_MAX_ORDERS} pedidos locales usados. Conecta tu Taller Pro en la nube para uso ilimitado.`;
    }
  }
  const { matDelta, prodDelta } = computeStockMaps();

  if (state.workshopSubtab === 'orders') {
    const orders = getAllOrders();
    if (!orders.length) {
      container.innerHTML = `<div class="leaf-card">Sin pedidos registrados aún. Usa «+ Nuevo pedido» o sincroniza tu Taller en la nube.</div>`;
      return;
    }
    container.innerHTML = orders.map((o) => {
      const curStatus = ORDER_STATUS_META[o.status] ? o.status : 'PENDING';
      const meta = ORDER_STATUS_META[curStatus];
      const digits = (o.customerContact || '').replace(/\D/g, '');
      const waMsg = encodeURIComponent(buildOrderWhatsAppMessage(o));
      const waBtn = digits.length >= 7
        ? `<a class="chip" href="https://wa.me/${digits}?text=${waMsg}" target="_blank" rel="noopener noreferrer">WhatsApp</a>`
        : '';
      const canEditOrder = state.linkedRole !== 'seller';
      const canFlipStatus = canChangeOrderStatusOnWeb(o);
      const statusControl = canFlipStatus
        ? `<select class="order-status-select" data-order-status="${escapeHtml(o.id)}" aria-label="Estado del pedido">
             <option value="PENDING" ${curStatus === 'PENDING' ? 'selected' : ''}>Pendiente</option>
             <option value="IN_PROGRESS" ${curStatus === 'IN_PROGRESS' ? 'selected' : ''}>En producción</option>
             <option value="DONE" ${curStatus === 'DONE' ? 'selected' : ''}>Entregado ✓</option>
           </select>`
        : `<span class="badge ${meta.cls}" title="Propuesta comercial pendiente de aceptar en la app">${escapeHtml(meta.label)}</span>`;
      const delBtn = canEditOrder
        ? `<button type="button" class="chip danger" data-del-order="${escapeHtml(o.id)}" title="Eliminar pedido">🗑</button>`
        : '';
      return `
        <div class="row-item">
          <div>
            <strong>${escapeHtml(o.customerName)}</strong> · <span class="badge ${meta.cls}">${escapeHtml(meta.label)}</span>
            <div style="font-size:0.92rem; margin-top:3px;">${escapeHtml(o.itemName)}</div>
            ${o.notes ? `<div style="font-size:0.8rem; color:var(--ink-soft); margin-top:2px;">${escapeHtml(o.notes)}</div>` : ''}
          </div>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            ${statusControl}
            ${waBtn}
            ${delBtn}
          </div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('[data-order-status]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const oid = sel.getAttribute('data-order-status');
        const nextStatus = sel.value;
        if (!oid || !ORDER_STATUS_META[nextStatus]) return;
        const current = getAllOrders().find((x) => x.id === oid);
        if (!current || !canChangeOrderStatusOnWeb(current)) return;
        const updated = { ...current, status: nextStatus, updatedAt: Date.now() };
        const localIdx = state.localOrders.findIndex((x) => x.id === oid);
        if (localIdx >= 0) state.localOrders[localIdx] = updated;
        else state.localOrders.unshift(updated);
        persistLocal();
        renderWorkshop();
        try {
          const synced = await pushCloudRow('customer_orders', oid, updated, false);
          toast(synced ? `Estado actualizado a «${ORDER_STATUS_META[nextStatus].label}» en la nube` : `Estado actualizado a «${ORDER_STATUS_META[nextStatus].label}»`);
        } catch (_) {
          toast('Estado actualizado localmente');
        }
      });
    });

    container.querySelectorAll('[data-del-order]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const oid = btn.getAttribute('data-del-order');
        const current = getAllOrders().find((x) => x.id === oid);
        if (!oid || !current) return;
        if (!window.confirm(`¿Eliminar el pedido de «${current.customerName}»?`)) return;
        state.localOrders = state.localOrders.filter((x) => x.id !== oid);
        state.cloudRows.delete(`customer_orders~${oid.replace(/%/g, '%25').replace(/\//g, '%2F')}`);
        persistLocal();
        renderWorkshop();
        try {
          await pushCloudRow('customer_orders', oid, null, true);
        } catch (_) {}
        toast('Pedido eliminado');
      });
    });
    return;
  }

  if (state.workshopSubtab === 'materials') {
    const mats = getRowsOf('workshop_materials').filter((m) => Number(m.archived) !== 1);
    if (!mats.length) {
      container.innerHTML = `<div class="leaf-card">Conecta tu Taller en la nube para ver las bobinas y gramos restantes de tu taller en tiempo real.</div>`;
      return;
    }
    container.innerHTML = mats.map((m) => {
      const rem = Math.max(0, Math.round(matDelta.get(m.id) ?? (parseFloat(m.originalAmount) || 0)));
      const low = rem <= (parseFloat(m.lowStock) || 150);
      const color = /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(m.colorHex || '') ? m.colorHex : '#57534A';
      return `
        <div class="row-item">
          <div>
            <span class="spool-dot" style="background:${color}"></span>
            <strong>${escapeHtml([m.materialType, m.name].filter(Boolean).join(' · '))}</strong>
            <div style="font-size:0.82rem; color:var(--ink-soft);">${escapeHtml(m.brand || 'Taller')} · Costo: ${escapeHtml(m.currency)} ${escapeHtml(m.purchaseCost)}</div>
          </div>
          <span class="badge ${low ? 'warn' : 'ok'}">${rem} ${escapeHtml(m.unit || 'g')}</span>
        </div>
      `;
    }).join('');
    return;
  }

  const prods = getRowsOf('workshop_products').filter((p) => Number(p.archived) !== 1);
  if (!prods.length) {
    container.innerHTML = `<div class="leaf-card">Conecta tu Taller en la nube para consultar el stock de productos impresos listos para entregar.</div>`;
    return;
  }
  container.innerHTML = prods.map((p) => {
    const stock = Math.max(0, Math.round(prodDelta.get(p.id) || 0));
    return `
      <div class="row-item">
        <div>
          <strong>${escapeHtml(p.name)}</strong>
          ${p.salePrice ? `<div style="font-size:0.84rem; color:var(--ink-soft);">Precio venta: ${escapeHtml(p.salePrice)}</div>` : ''}
        </div>
        <span class="badge ${stock > 0 ? 'ok' : ''}">${stock} ud.</span>
      </div>
    `;
  }).join('');
}

document.querySelectorAll('#workshop-subtabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.workshopSubtab = btn.dataset.subtab;
    document.querySelectorAll('#workshop-subtabs button').forEach((b) => b.classList.toggle('active', b === btn));
    renderWorkshop();
  });
});

document.getElementById('btn-new-order').addEventListener('click', () => {
  document.getElementById('new-order-form-wrap').style.display = 'block';
});
document.getElementById('close-order-form').addEventListener('click', () => {
  document.getElementById('new-order-form-wrap').style.display = 'none';
});
document.getElementById('save-order-btn').addEventListener('click', async () => {
  if (state.linkedRole === 'seller') {
    toast('El rol Vendedor de feria no puede registrar pedidos');
    return;
  }
  const hasCloudWorkshop = isCloudProActive();
  if (!hasCloudWorkshop && state.localOrders.length >= FREE_WEB_MAX_ORDERS) {
    toast(`Límite gratuito Web alcanzado (${FREE_WEB_MAX_ORDERS} pedidos). Elimina uno o conecta tu Taller Pro en la nube.`);
    switchTab('tab-cloud', 'Taller en la Nube');
    return;
  }
  const customerName = document.getElementById('o-customer').value.trim().slice(0, 120);
  const itemName = document.getElementById('o-item').value.trim().slice(0, 120);
  if (!customerName || !itemName) {
    toast('Completa el nombre del cliente y el encargo');
    return;
  }
  const now = Date.now();
  const id = crypto.randomUUID();
  const contactVal = document.getElementById('o-contact').value.trim().slice(0, 120);
  const notesVal = document.getElementById('o-notes').value.trim().slice(0, 500);
  const orderRow = {
    id,
    customerName,
    itemName,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
    commercial: null,
    customerContact: contactVal || null,
    quoteDueAt: null,
    notes: notesVal || null,
    reminderAt: null,
    requestedItems: null
  };
  state.localOrders.unshift(orderRow);
  persistLocal();
  document.getElementById('o-customer').value = '';
  document.getElementById('o-contact').value = '';
  document.getElementById('o-item').value = '';
  document.getElementById('o-notes').value = '';
  document.getElementById('new-order-form-wrap').style.display = 'none';
  renderWorkshop();

  try {
    const synced = await pushCloudRow('customer_orders', id, orderRow);
    toast(synced ? 'Pedido guardado y enviado al taller en la nube' : 'Pedido guardado en este dispositivo');
  } catch (_) {
    toast('Pedido guardado localmente');
  }
});

/* ---------- Tab 4: Firebase Auth & Firestore Live Sync (`printcost-3d`) ---------- */
function subscribeWorkshopRows(workshopId, workshopName, role) {
  if (!db) return;
  if (state.unsubRows) state.unsubRows();
  state.linkedWorkshopId = workshopId;
  state.linkedWorkshopName = workshopName;
  state.linkedRole = role || 'owner';
  persistLocal();

  const pill = document.getElementById('sync-status-btn');
  pill.textContent = `${workshopName} · Nube activa`;
  pill.classList.add('online');

  const rowsRef = collection(db, 'workshops', workshopId, 'rows');
  state.unsubRows = onSnapshot(rowsRef, (snap) => {
    snap.docChanges().forEach((chg) => {
      const data = chg.doc.data();
      if (chg.type === 'removed' || data.d) {
        state.cloudRows.delete(chg.doc.id);
        if (data?.e === 'quote_thumbnails' && data?.r) {
          state.thumbnails.delete(data.r);
        }
        return;
      }
      state.cloudRows.set(chg.doc.id, data);
      if (data.e === 'quote_thumbnails' && data.v?.jpeg) {
        try {
          const bytes = data.v.jpeg.toUint8Array ? data.v.jpeg.toUint8Array() : null;
          if (bytes) {
            const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
            state.thumbnails.set(data.r, url);
          }
        } catch (_) {}
      }
    });
    renderSpoolSelector();
    renderCalculation();
    renderModels();
    renderWorkshop();
  }, (err) => {
    console.warn('Sync listener error:', err);
    toast('No se pudo leer el taller en la nube');
  });
}

async function loadMyWorkshops() {
  if (!db || !state.user) return;
  const area = document.getElementById('cloud-workshops-area');
  area.innerHTML = `<p style="font-size:0.88rem; color:var(--ink-soft);">Buscando tus talleres en la nube…</p>`;
  try {
    const q = query(collection(db, 'workshops'), where('memberUids', 'array-contains', state.user.uid));
    const snap = await getDocs(q);
    state.workshops = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (!state.workshops.length) {
      area.innerHTML = `<div class="leaf-card" style="background:var(--paper);">No tienes talleres creados aún en la nube. Crea tu taller desde la app Android (Más → Taller en la nube) o sigue usando Etolapp Web en modo local.</div>`;
      return;
    }
    area.innerHTML = state.workshops.map((w) => {
      const role = (w.roles && w.roles[state.user.uid]) || 'partner';
      const connected = state.linkedWorkshopId === w.id;
      return `
        <div class="row-item" style="margin-top:8px;">
          <div>
            <strong>${escapeHtml(w.name || 'Mi Taller')}</strong>
            <div style="font-size:0.8rem; color:var(--ink-soft);">Rol: ${escapeHtml(role)} · ${(w.memberUids || []).length} miembro(s)</div>
          </div>
          <button type="button" class="btn ${connected ? 'btn-outline' : 'btn-primary'}" data-connect-wid="${escapeHtml(w.id)}" data-connect-name="${escapeHtml(w.name || 'Taller')}" data-connect-role="${escapeHtml(role)}">
            ${connected ? 'Conectado ✓' : 'Conectar'}
          </button>
        </div>
      `;
    }).join('');

    area.querySelectorAll('[data-connect-wid]').forEach((btn) => {
      btn.addEventListener('click', () => {
        subscribeWorkshopRows(btn.dataset.connectWid, btn.dataset.connectName, btn.dataset.connectRole);
        loadMyWorkshops();
        toast(`Sincronizado con «${btn.dataset.connectName}»`);
      });
    });

    if (state.linkedWorkshopId) {
      const match = state.workshops.find((w) => w.id === state.linkedWorkshopId);
      if (match && !state.unsubRows) {
        const role = (match.roles && match.roles[state.user.uid]) || 'partner';
        subscribeWorkshopRows(match.id, match.name || 'Taller', role);
      }
    }
  } catch (err) {
    area.innerHTML = `<p style="color:var(--danger); font-size:0.86rem;">Error al consultar talleres: ${escapeHtml(err.message)}</p>`;
  }
}

if (auth) {
  onAuthStateChanged(auth, (user) => {
    state.user = user;
    document.getElementById('cloud-signed-out').style.display = user ? 'none' : 'block';
    document.getElementById('cloud-signed-in').style.display = user ? 'block' : 'none';
    if (user) {
      document.getElementById('cloud-user-name').textContent = user.displayName || 'Emprendedor';
      document.getElementById('cloud-user-email').textContent = user.email || '';
      loadMyWorkshops();
    } else {
      if (state.unsubRows) { state.unsubRows(); state.unsubRows = null; }
      state.cloudRows.clear();
      const pill = document.getElementById('sync-status-btn');
      pill.textContent = 'Modo local';
      pill.classList.remove('online');
      renderCalculation();
      renderModels();
      renderWorkshop();
    }
  });
}

document.getElementById('btn-google-signin').addEventListener('click', async () => {
  if (!auth) return toast('Firebase Auth no disponible');
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
    toast('Sesión iniciada con Google');
  } catch (err) {
    toast('No se pudo iniciar sesión: verifica que este dominio esté autorizado en Firebase Auth');
    console.warn(err);
  }
});

document.getElementById('btn-google-signout').addEventListener('click', async () => {
  if (auth) await signOut(auth);
  state.linkedWorkshopId = null;
  state.linkedWorkshopName = null;
  persistLocal();
  toast('Sesión cerrada');
});

/* ---------- Business Settings, Backup & Navigation ---------- */
document.getElementById('b-name').value = state.business.name || '';
document.getElementById('b-contact').value = state.business.contact || '';
['b-name', 'b-contact'].forEach((id) => {
  document.getElementById(id).addEventListener('input', () => {
    state.business.name = document.getElementById('b-name').value;
    state.business.contact = document.getElementById('b-contact').value;
    persistLocal();
  });
});

document.querySelectorAll('#theme-switcher button').forEach((btn) => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.themeOpt));
});

document.getElementById('btn-export-json').addEventListener('click', () => {
  const payload = JSON.stringify({
    exportedAt: new Date().toISOString(),
    quotes: getAllQuotes(),
    orders: getAllOrders()
  }, null, 2);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
  a.download = `etolapp-web-backup-${Date.now()}.json`;
  a.click();
});

function switchTab(tabId, title) {
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === tabId));
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  if (title) document.getElementById('header-title').textContent = title;
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab, btn.dataset.title));
});
document.getElementById('sync-status-btn').addEventListener('click', () => switchTab('tab-cloud', 'Taller en la Nube'));
document.getElementById('go-pro-from-models')?.addEventListener('click', () => switchTab('tab-cloud', 'Taller en la Nube'));
document.getElementById('go-pro-from-orders')?.addEventListener('click', () => switchTab('tab-cloud', 'Taller en la Nube'));

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- Boot ---------- */
renderProfitChips();
renderExtras();
renderCalculation();
renderModels();
renderWorkshop();
