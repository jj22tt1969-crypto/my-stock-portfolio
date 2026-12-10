// Global state
let currentPortfolioData = null;
let detailChartInstance = null;
let currentAssetType = 'STOCK';
let activeAssetCategory = 'STOCK';

// STEP 7: 현재가 조회 비동기 시퀀스 및 화면 상태 관리
let quoteFetchSeq = 0;
let quoteAbortController = null;
let isQuoteAnalysisOpen = false;
let quoteEntryAssetType = null;

let autoRefreshTimer = null;
let countdownTimer = null;
let refreshSecondsLeft = 15;
let previousStockPrices = {};

let newWorkerWaiting = null;
let pwaUpdateReloadRequested = false;
let pwaReloading = false;
let pwaUpdateToastDismissed = false;
let pwaSwInitTimestamp = Date.now();
let pwaHasUserInteracted = false;
let pwaMobileAutoUpdateInFlight = false;
const PWA_STARTUP_AUTO_UPDATE_WINDOW_MS = 15000;
const PWA_AUTO_RELOAD_COOLDOWN_MS = 30000;
const PWA_AUTO_RELOAD_TS_KEY = 'quant_pwa_auto_reload_ts';

/**
 * 5차 고도화: 추세필터(trend_filter) 결과 UI 포맷터
 */
function formatTrendFilterInfo(tf, origDecision, finalDecision) {
    origDecision = origDecision || finalDecision || 'HOLD';
    finalDecision = finalDecision || origDecision;

    if (!tf || typeof tf !== 'object') {
        return {
            badgeHtml: `<span class="trend-filter-badge normal">정상 추세</span>`,
            diffText: `[판단: ${finalDecision}]`,
            reasonText: '추세 정배열 / 정상 구역',
            statusCategory: 'NORMAL'
        };
    }

    const active = tf.active;
    const status = tf.status || 'NORMAL';
    const exceptions = tf.exceptions || [];
    const rawReason = tf.reason || '';

    let badgeList = [];
    let statusCategory = 'NORMAL';

    if (status === 'BUY_RESTRICTED') {
        statusCategory = 'RESTRICTED';
        badgeList.push(`<span class="trend-filter-badge restricted">⚠️ MA60/MA120 역배열 BUY 억제</span>`);
    } else if (status === 'ALLOWED_BY_EXCEPTION') {
        statusCategory = 'ALLOWED';
        if (exceptions.length > 0) {
            exceptions.forEach(exc => {
                if (exc.includes('Smart Money') || exc.includes('큰손')) {
                    badgeList.push(`<span class="trend-filter-badge allowed">🟢 Smart Money 예외 허용</span>`);
                } else if (exc.includes('쌍끌이') || exc.includes('외인+기관') || exc.includes('외국인')) {
                    badgeList.push(`<span class="trend-filter-badge allowed">🟢 외인+기관 예외 허용</span>`);
                } else if (exc.includes('RSI')) {
                    badgeList.push(`<span class="trend-filter-badge allowed">🟢 RSI 과매도 반등 예외 허용</span>`);
                } else if (exc.includes('Timing') || exc.includes('볼린저') || exc.includes('Bollinger')) {
                    badgeList.push(`<span class="trend-filter-badge allowed">🟢 Bollinger 하단 반등 예외 허용</span>`);
                } else {
                    badgeList.push(`<span class="trend-filter-badge allowed">🟢 예외 허용 (${exc})</span>`);
                }
            });
        } else {
            badgeList.push(`<span class="trend-filter-badge allowed">🟢 기술적 예외 허용</span>`);
        }
    } else {
        statusCategory = 'NORMAL';
        badgeList.push(`<span class="trend-filter-badge normal">정상 추세</span>`);
    }

    let diffText = '';
    if (origDecision !== finalDecision) {
        diffText = `[원본: ${origDecision} ➔ 최종: ${finalDecision}]`;
    } else {
        diffText = `[판단: ${finalDecision}]`;
    }

    let reasonText = rawReason;
    if (status === 'BUY_RESTRICTED') {
        reasonText = rawReason || 'MA60/MA120 역배열 하락추세 구간으로 위험 관리를 위해 매수 신호가 HOLD로 억제되었습니다.';
    } else if (status === 'ALLOWED_BY_EXCEPTION') {
        reasonText = rawReason || `MA60/MA120 역배열 구간이나 예외 조건 충족으로 매수가 허용되었습니다.`;
    } else if (!active) {
        reasonText = 'MA60/MA120 정배열 또는 일반 추세 구역입니다.';
    }

    return {
        badgeHtml: badgeList.join(' '),
        diffText: diffText,
        reasonText: reasonText,
        statusCategory: statusCategory
    };
}


document.addEventListener("DOMContentLoaded", () => {
    initTheme();
    initApp();
    initMobileKeyboardHandler();
    registerServiceWorker();
    initMobileExitHandler();
});

function isMobilePwaAutoUpdateContext() {
    const host = (window.location && window.location.hostname) || '';
    // PC 로컬 앱 (localhost:8800 / localhost:8801)은 기존 업데이트 알림·승인 방식 100% 유지
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
        return false;
    }
    const ua = navigator.userAgent || '';
    const isMobileUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
    const isStandalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
        || window.navigator.standalone === true;
    const isNarrowViewport = window.innerWidth <= 768;
    return isMobileUA || isStandalone || isNarrowViewport;
}

function isWithinAutoReloadCooldown() {
    try {
        const lastTs = Number(sessionStorage.getItem(PWA_AUTO_RELOAD_TS_KEY) || '0');
        return lastTs > 0 && (Date.now() - lastTs) < PWA_AUTO_RELOAD_COOLDOWN_MS;
    } catch (e) {
        return false;
    }
}

function markAutoReloadCooldown() {
    try {
        sessionStorage.setItem(PWA_AUTO_RELOAD_TS_KEY, String(Date.now()));
    } catch (e) {
        // sessionStorage 미지원 환경에서는 메모리 플래그(pwaReloading)로 1회 제한 유지
    }
}

function canAutoApplyMobileUpdateAtStartup() {
    if (!isMobilePwaAutoUpdateContext()) return false;
    if (pwaReloading || pwaMobileAutoUpdateInFlight) return false;
    // 앱 사용 도중(사용자 조작 발생 또는 초기 기동 구간 15초 경과)에는 강제 새로고침 금지 -> 다음 실행 시 적용
    if (pwaHasUserInteracted) return false;
    if ((Date.now() - pwaSwInitTimestamp) > PWA_STARTUP_AUTO_UPDATE_WINDOW_MS) return false;
    // 동일 버전 반복 새로고침 및 무한 재실행 방지 쿨다운(30초)
    if (isWithinAutoReloadCooldown()) return false;
    return true;
}

function attemptMobileStartupAutoUpdate(worker) {
    if (!worker || worker.state !== 'installed') return;
    hidePwaUpdateToast();

    if (!canAutoApplyMobileUpdateAtStartup()) {
        console.log('[PWA] Mobile update deferred until next launch (active usage or cooldown).');
        return;
    }

    pwaMobileAutoUpdateInFlight = true;
    pwaUpdateReloadRequested = true;
    try {
        worker.postMessage({ type: 'SKIP_WAITING' });
        console.log('[PWA] Mobile startup auto-update triggered (SKIP_WAITING).');
    } catch (e) {
        // 업데이트 전송 실패 시 강제 새로고침 없이 기존 버전으로 정상 사용 유지
        pwaMobileAutoUpdateInFlight = false;
        pwaUpdateReloadRequested = false;
        console.warn('[PWA] Mobile auto-update postMessage failed; continuing with current version:', e);
    }
}

function trackPwaWorkerLifecycle(worker) {
    if (!worker || worker._pwaTracked) return;
    worker._pwaTracked = true;

    const handleState = () => {
        if (worker.state === 'installed') {
            if (navigator.serviceWorker.controller) {
                // 기존 활성 컨트롤러가 있을 때만 '업데이트 대기'로 판정 (최초 설치는 제외)
                newWorkerWaiting = worker;
                if (isMobilePwaAutoUpdateContext()) {
                    // 모바일 PWA: 팝업 없이 시작 시 자동 적용 (사용 중이면 다음 실행으로 보류)
                    attemptMobileStartupAutoUpdate(worker);
                } else {
                    // PC 로컬 앱: 기존 업데이트 팝업 및 수동 승인 방식 100% 유지
                    showPwaUpdateToast();
                }
            } else {
                console.log('[PWA] ServiceWorker initial install complete.');
            }
        } else if (worker.state === 'activated') {
            if (pwaUpdateReloadRequested) {
                if (pwaMobileAutoUpdateInFlight) {
                    markAutoReloadCooldown();
                }
                performSinglePwaReload();
            } else if (newWorkerWaiting === worker || !newWorkerWaiting) {
                // 이미 활성화된 워커에 대한 잘못된 대기 상태 및 알림 즉시 정리
                newWorkerWaiting = null;
                hidePwaUpdateToast();
            }
        } else if (worker.state === 'redundant') {
            // 업데이트 설치/활성화 실패 시 기존 버전으로 정상 사용 가능하도록 상태 원복
            if (newWorkerWaiting === worker) {
                newWorkerWaiting = null;
            }
            pwaMobileAutoUpdateInFlight = false;
            pwaUpdateReloadRequested = false;
            hidePwaUpdateToast();
            console.warn('[PWA] ServiceWorker became redundant; continuing safely with existing version.');
        }
    };

    worker.addEventListener('statechange', handleState);
    handleState();
}

function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    // 앱 사용 도중 강제 새로고침 방지를 위한 최초 사용자 조작 감지
    const markUserInteracted = () => {
        pwaHasUserInteracted = true;
    };
    ['pointerdown', 'touchstart', 'keydown', 'input'].forEach((evt) => {
        window.addEventListener(evt, markUserInteracted, { passive: true, once: true });
    });

    const initSw = () => {
        pwaSwInitTimestamp = Date.now();
        if (isMobilePwaAutoUpdateContext()) {
            hidePwaUpdateToast();
        }

        navigator.serviceWorker.register('/sw.js').then((registration) => {
            console.log('[PWA] ServiceWorker registered with scope:', registration.scope);

            // 1. 이미 대기(waiting) 중인 신규 워커가 있고 기존 컨트롤러가 있는 경우 상태 추적 연결
            if (registration.waiting) {
                trackPwaWorkerLifecycle(registration.waiting);
            }

            // 2. 신규 버전 다운로드 감지 (installing -> installed/waiting -> activated 전 구간 추적)
            registration.addEventListener('updatefound', () => {
                const installingWorker = registration.installing;
                if (installingWorker) {
                    trackPwaWorkerLifecycle(installingWorker);
                }
            });
        }).catch((err) => {
            // 등록 실패 시 기존 버전으로 정상 사용 유지
            pwaMobileAutoUpdateInFlight = false;
            pwaUpdateReloadRequested = false;
            console.warn('[PWA] ServiceWorker registration failed:', err);
        });

        // 3. 컨트롤러 전환 시 업데이트 승인(모바일 자동 또는 PC 수동)에 의한 경우에만 1회 새로고침
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (pwaUpdateReloadRequested) {
                if (pwaMobileAutoUpdateInFlight) {
                    markAutoReloadCooldown();
                }
                performSinglePwaReload();
            } else {
                newWorkerWaiting = null;
                hidePwaUpdateToast();
                console.log('[PWA] ServiceWorker controller updated without forced reload.');
            }
        });
    };

    if (document.readyState === 'complete') {
        initSw();
    } else {
        window.addEventListener('load', initSw, { once: true });
    }
}

function showPwaUpdateToast() {
    // 모바일 PWA 환경에서는 업데이트 팝업을 표시하지 않음
    if (isMobilePwaAutoUpdateContext()) {
        hidePwaUpdateToast();
        return;
    }
    if (pwaUpdateToastDismissed || pwaReloading) return;
    const toast = document.getElementById('pwaUpdateToast');
    const reloadBtn = document.getElementById('btnPwaReload');
    if (reloadBtn) {
        reloadBtn.disabled = false;
        reloadBtn.textContent = '새로고침 적용';
    }
    if (toast) {
        toast.style.display = 'flex';
    }
}

function hidePwaUpdateToast() {
    const toast = document.getElementById('pwaUpdateToast');
    if (toast) {
        toast.style.display = 'none';
    }
}

function dismissPwaUpdateToast() {
    pwaUpdateToastDismissed = true;
    hidePwaUpdateToast();
}
window.dismissPwaUpdateToast = dismissPwaUpdateToast;

function performSinglePwaReload() {
    if (pwaReloading) return;
    pwaReloading = true;
    newWorkerWaiting = null;
    hidePwaUpdateToast();
    window.location.reload();
}

async function reloadPwaApp() {
    if (pwaReloading) return;
    pwaUpdateReloadRequested = true;
    pwaUpdateToastDismissed = false;

    const reloadBtn = document.getElementById('btnPwaReload');
    if (reloadBtn) {
        reloadBtn.disabled = true;
        reloadBtn.textContent = '적용 중...';
    }

    let targetWorker = (newWorkerWaiting && newWorkerWaiting.state === 'installed') ? newWorkerWaiting : null;

    // 참조가 유실되었거나 최신 대기 워커가 생겼을 경우 registration.waiting 재조회
    if (!targetWorker && 'serviceWorker' in navigator) {
        try {
            const reg = await navigator.serviceWorker.getRegistration();
            if (reg && reg.waiting && reg.waiting.state === 'installed') {
                targetWorker = reg.waiting;
                newWorkerWaiting = targetWorker;
            }
        } catch (e) {
            console.warn('[PWA] getRegistration failed during reload:', e);
        }
    }

    if (targetWorker && targetWorker.state === 'installed') {
        try {
            targetWorker.postMessage({ type: 'SKIP_WAITING' });
        } catch (e) {
            console.warn('[PWA] SKIP_WAITING postMessage failed, reloading directly:', e);
            performSinglePwaReload();
            return;
        }
        // 안전장치: 1.2초 내 controllerchange 미수신 시 1회 새로고침으로 무반응 방지
        setTimeout(() => {
            if (!pwaReloading) {
                performSinglePwaReload();
            }
        }, 1200);
    } else {
        // 대기 워커가 없거나 이미 activated/redundant 상태이면 즉시 정리 후 1회 새로고침
        performSinglePwaReload();
    }
}
window.reloadPwaApp = reloadPwaApp;

function initMobileKeyboardHandler() {
    const qaInput = document.getElementById('qaQuestionText');
    if (qaInput) {
        qaInput.addEventListener('focus', () => {
            setTimeout(() => {
                qaInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 300);
        });
    }
}

// ==========================================
// 테마 관리 (다크 미드나잇 vs 회백색 아이케어 모드)
// ==========================================
function initTheme() {
    const savedTheme = localStorage.getItem('app-theme') || 'dark';
    setTheme(savedTheme);
}

function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    document.body.setAttribute('data-theme', theme);
    localStorage.setItem('app-theme', theme);

    const themeIcon = document.getElementById('themeIcon');
    const themeText = document.getElementById('themeText');
    if (themeIcon && themeText) {
        if (theme === 'light') {
            themeIcon.textContent = '☀️';
            themeText.textContent = '주간';
        } else {
            themeIcon.textContent = '🌙';
            themeText.textContent = '야간';
        }
    }
}

function toggleTheme() {
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const nextTheme = currentTheme === 'dark' ? 'light' : 'dark';
    setTheme(nextTheme);
}







let isServerWakeInProgress = false;
let serverReady = false;

async function checkServerHealth() {
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3500);
        const resp = await fetch('/api/health', { signal: controller.signal });
        clearTimeout(timeoutId);

        if (!resp.ok) return false;
        const contentType = resp.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) return false;

        const data = await resp.json();
        return data && data.status === 'ok';
    } catch (e) {
        return false;
    }
}

function showWakingOverlay(msg, isTimeout = false) {
    const grid = document.getElementById('stockGrid');
    if (grid) {
        grid.innerHTML = `
            <div class="loading-box" style="grid-column: 1 / -1; padding: 36px 20px; text-align: center; background: rgba(15, 23, 42, 0.85); border-radius: 12px; border: 1px solid ${isTimeout ? 'rgba(239, 68, 68, 0.4)' : 'rgba(56, 189, 248, 0.4)'};">
                <div class="spinner" style="margin: 0 auto 12px auto; width: 28px; height: 28px; border: 3px solid rgba(56, 189, 248, 0.2); border-top-color: #38bdf8; border-radius: 50%; animation: spin 1s linear infinite;"></div>
                <div style="font-size: 15px; font-weight: 800; color: ${isTimeout ? '#fca5a5' : '#38bdf8'}; margin-bottom: 6px;">
                    ${isTimeout ? '⚠️ 연결 지연' : '⚡ Render 서버 가동 중'}
                </div>
                <div style="font-size: 13px; color: #cbd5e1;">${escapeHtml(msg)}</div>
            </div>
        `;
    }
}

async function initApp() {
    if (serverReady) {
        await Promise.all([
            fetchMarketOverview().catch(e => console.warn(e)),
            fetchPortfolioData().catch(e => console.warn(e))
        ]);
        startAutoRefresh();
        initAddStockFormEvents();
        return;
    }

    if (isServerWakeInProgress) return;
    isServerWakeInProgress = true;

    // 1차 즉시 Health 확인 (이미 서버가 살아있으면 0ms 직행)
    const isHealthy = await checkServerHealth();
    if (isHealthy) {
        serverReady = true;
        isServerWakeInProgress = false;
        await Promise.all([
            fetchMarketOverview().catch(e => console.warn(e)),
            fetchPortfolioData().catch(e => console.warn(e))
        ]);
        startAutoRefresh();
        initAddStockFormEvents();
        return;
    }

    // 서버가 Cold Start 수면 상태 (WAKING) -> Polling 시작
    showWakingOverlay('서버를 시작하고 있습니다. 잠시만 기다려 주세요...');

    let attempts = 0;
    const maxAttempts = 20; // 20회 * 3초 = 60초 제한

    const wakeInterval = setInterval(async () => {
        attempts += 1;
        const healthy = await checkServerHealth();
        if (healthy) {
            clearInterval(wakeInterval);
            serverReady = true;
            isServerWakeInProgress = false;
            await Promise.all([
                fetchMarketOverview().catch(e => console.warn(e)),
                fetchPortfolioData().catch(e => console.warn(e))
            ]);
            startAutoRefresh();
            initAddStockFormEvents();
            return;
        }

        if (attempts >= maxAttempts) {
            clearInterval(wakeInterval);
            isServerWakeInProgress = false;
            showWakingOverlay('서버 연결이 지연되고 있습니다. 잠시 후 다시 시도해 주세요.', true);
        }
    }, 3000);
}

// 1. 실시간 타이머 및 컨트롤 로직
function startAutoRefresh() {
    stopAutoRefresh();
    refreshSecondsLeft = 15;
    updateRefreshTimerUI();

    countdownTimer = setInterval(() => {
        refreshSecondsLeft -= 1;
        if (refreshSecondsLeft <= 0) {
            refreshSecondsLeft = 15;
            // STOCK / ETF 포트폴리오 화면에서만 live-prices 자동 호출 (불필요한 서버 부하 및 화면 간섭 방지)
            if (currentAssetType === 'STOCK' || currentAssetType === 'ETF') {
                updatePortfolioLivePricesOnly();
            }
            fetchMarketOverview();
        }
        updateRefreshTimerUI();
    }, 1000);
}

function stopAutoRefresh() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;
}

function toggleAutoRefresh(enabled) {
    const timerElem = document.getElementById('refreshTimer');
    if (enabled) {
        startAutoRefresh();
    } else {
        stopAutoRefresh();
        if (timerElem) timerElem.innerText = '⚡ 실시간 갱신 OFF';
    }
}

function updateRefreshTimerUI() {
    const timerElem = document.getElementById('refreshTimer');
    if (timerElem && countdownTimer) {
        timerElem.innerText = `⚡ 실시간 갱신 ON (${refreshSecondsLeft}s)`;
    }
}

async function manualRefreshPortfolio() {
    const btn = document.getElementById('btnRefresh');
    if (btn) {
        btn.classList.add('spin-anim');
        btn.innerText = '🔄 갱신 중...';
    }
    await fetchMarketOverview();
    await fetchPortfolioData(false);

    if (btn) {
        btn.classList.remove('spin-anim');
        btn.innerText = '🔄 실시간 새로고침';
    }

    const toggle = document.getElementById('autoRefreshToggle');
    if (toggle && toggle.checked) {
        refreshSecondsLeft = 15;
        updateRefreshTimerUI();
    }
}

// 2. 실시간 시장 지수 수집 및 바 업데이트
async function fetchMarketOverview() {
    try {
        const resp = await fetch('/api/market/overview');
        if (!resp.ok) return;
        const contentType = resp.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) return;
        const data = await resp.json();

        const indices = data.indices || {};
        if (indices.kospi && indices.kospi.value) {
            const c = indices.kospi.change || 0;
            const r = indices.kospi.rate !== undefined ? indices.kospi.rate : null;
            const rateStr = r !== null ? `, ${r >= 0 ? '+' : ''}${r.toFixed(2)}%` : '';
            document.getElementById('kospiVal').innerText = `${indices.kospi.value.toLocaleString()} (${c >= 0 ? '+' : ''}${c}${rateStr})`;
        }
        if (indices.kosdaq && indices.kosdaq.value) {
            const c = indices.kosdaq.change || 0;
            const r = indices.kosdaq.rate !== undefined ? indices.kosdaq.rate : null;
            const rateStr = r !== null ? `, ${r >= 0 ? '+' : ''}${r.toFixed(2)}%` : '';
            document.getElementById('kosdaqVal').innerText = `${indices.kosdaq.value.toLocaleString()} (${c >= 0 ? '+' : ''}${c}${rateStr})`;
        }
        if (indices.exchange_rate && indices.exchange_rate.value) {
            document.getElementById('usdVal').innerText = `${indices.exchange_rate.value.toLocaleString()} 원`;
        }
        if (indices.sp500 && indices.sp500.value) {
            const c = indices.sp500.change || 0;
            const r = indices.sp500.rate !== undefined ? indices.sp500.rate : null;
            const rateStr = r !== null ? `, ${r >= 0 ? '+' : ''}${r.toFixed(2)}%` : '';
            const el = document.getElementById('sp500Val');
            if (el) el.innerText = `${indices.sp500.value.toLocaleString()} (${c >= 0 ? '+' : ''}${c}${rateStr})`;
        }
        if (indices.nasdaq && indices.nasdaq.value) {
            const c = indices.nasdaq.change || 0;
            const r = indices.nasdaq.rate !== undefined ? indices.nasdaq.rate : null;
            const rateStr = r !== null ? `, ${r >= 0 ? '+' : ''}${r.toFixed(2)}%` : '';
            const el = document.getElementById('nasdaqVal');
            if (el) el.innerText = `${indices.nasdaq.value.toLocaleString()} (${c >= 0 ? '+' : ''}${c}${rateStr})`;
        }
    } catch (e) {
        console.warn("Market overview fetch failed:", e);
    }
}



function switchAssetType(assetType) {
    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.mobile-nav-btn').forEach(el => el.classList.remove('active'));

    const summarySec = document.getElementById('portfolioSummarySection');
    const portfolioView = document.getElementById('portfolioDashboardView');
    const qaView = document.getElementById('qaDashboardView');
    const ftSection = document.getElementById('forwardTestSection');
    const eventLinkView = document.getElementById('eventLinkDashboardView');
    const stockGrid = document.getElementById('stockGrid');
    const navActionsGroup = document.getElementById('navActionsGroup');
    const toolbarActions = document.getElementById('portfolioActionToolbar');
    const quoteArea = document.getElementById('singleQuoteResultArea');

    if (ftSection) ftSection.style.display = 'none';
    if (eventLinkView) eventLinkView.style.display = 'none';

    // 현재가(QUOTE) 이외의 메뉴로 전환 시 진행 중인 현재가 조회를 취소하고 현재가 창을 닫음 (기존 메뉴 화면 단독 표시 보장)
    if (assetType !== 'QUOTE') {
        if (typeof cancelInFlightQuoteSearch === 'function') {
            cancelInFlightQuoteSearch();
        }
        if (quoteArea) {
            quoteArea.style.display = 'none';
            quoteArea.classList.remove('pc-quote-modal-open');
        }
    }

    if (assetType === 'PORTFOLIO') {
        const mBtn = document.getElementById('mNavPortfolio');
        if (mBtn) mBtn.classList.add('active');
        const btn = document.getElementById('navStock');
        if (btn) btn.classList.add('active');

        if (portfolioView) portfolioView.style.display = 'block';
        if (qaView) qaView.style.display = 'none';
        if (eventLinkView) eventLinkView.style.display = 'none';
        if (summarySec) summarySec.style.display = '';
        if (stockGrid) stockGrid.style.display = 'grid';
        if (navActionsGroup) navActionsGroup.style.display = 'flex';
        if (toolbarActions) toolbarActions.style.display = 'flex';

        if (summarySec) {
            summarySec.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }

        currentAssetType = activeAssetCategory;
        if (portfolioRenderCache[currentAssetType]) {
            renderPortfolioUI(portfolioRenderCache[currentAssetType]);
            fetchPortfolioData(true);
        } else {
            fetchPortfolioData(false);
        }
        return;
    }

    if (assetType === 'QNA') {
        currentAssetType = 'QNA';
        const btn = document.getElementById('navQna');
        const mBtn = document.getElementById('mNavQna');
        if (btn) btn.classList.add('active');
        if (mBtn) mBtn.classList.add('active');
        if (portfolioView) portfolioView.style.display = 'none';
        if (qaView) qaView.style.display = 'block';
        if (eventLinkView) eventLinkView.style.display = 'none';
        if (navActionsGroup) navActionsGroup.style.display = 'flex';
        if (toolbarActions) toolbarActions.style.display = 'none';
        // F9B: Q&A 진입 시 loadUpcomingCalendar() 호출 완전 제거
        return;
    }

    if (assetType === 'EVENT_LINK') {
        currentAssetType = 'EVENT_LINK';
        const btn = document.getElementById('navEventLink');
        const mBtn = document.getElementById('mNavEventLink');
        if (btn) btn.classList.add('active');
        if (mBtn) mBtn.classList.add('active');
        if (portfolioView) portfolioView.style.display = 'none';
        if (qaView) qaView.style.display = 'none';
        if (eventLinkView) eventLinkView.style.display = 'block';
        if (summarySec) summarySec.style.display = 'none';
        if (stockGrid) stockGrid.style.display = 'none';
        if (ftSection) ftSection.style.display = 'none';
        if (navActionsGroup) navActionsGroup.style.display = 'flex';
        if (toolbarActions) toolbarActions.style.display = 'none';
        // F9B: Event & Link 진입 시에만 Lazy Load
        loadUpcomingCalendar();
        return;
    }

    if (assetType === 'FORWARD_TEST') {
        currentAssetType = 'FORWARD_TEST';
        const btn = document.getElementById('navForwardTest');
        const mBtn = document.getElementById('mNavForwardTest');
        if (btn) btn.classList.add('active');
        if (mBtn) mBtn.classList.add('active');
        if (portfolioView) portfolioView.style.display = 'block'; // keep parent visible
        if (qaView) qaView.style.display = 'none';
        if (eventLinkView) eventLinkView.style.display = 'none';
        if (summarySec) summarySec.style.display = 'none';
        if (stockGrid) stockGrid.style.display = 'none';
        if (ftSection) ftSection.style.display = 'block';
        if (navActionsGroup) navActionsGroup.style.display = 'flex';
        if (toolbarActions) toolbarActions.style.display = 'none';
        // 🧪 Forward Test 진입 시: 성숙한 신호 자동 평가(POST) -> 대시보드 갱신(GET) 순차 실행
        (async () => {
            await syncForwardTestOutcomes();
            await loadForwardTestDashboard();
        })();
        return;
    }

    if (assetType === 'QUOTE') {
        currentAssetType = 'QUOTE';
        quoteEntryAssetType = 'QUOTE';
        const mBtn = document.getElementById('mNavQuote');
        if (mBtn) mBtn.classList.add('active');

        // 다른 모든 메뉴 영역을 완전히 숨김 (내부 상태는 삭제/초기화하지 않고 보존)
        if (portfolioView) portfolioView.style.display = 'none';
        if (qaView) qaView.style.display = 'none';
        if (eventLinkView) eventLinkView.style.display = 'none';
        if (ftSection) ftSection.style.display = 'none';
        if (navActionsGroup) navActionsGroup.style.display = 'flex';
        if (toolbarActions) toolbarActions.style.display = 'none';

        if (quoteArea) {
            quoteArea.classList.remove('pc-quote-modal-open');
            quoteArea.style.display = 'block';
        }

        const mobileSearchBar = document.getElementById('mobileQuoteSearchBar');
        const emptyGuide = document.getElementById('mobileQuoteEmptyGuide');
        const resultHeader = document.getElementById('singleQuoteResultHeader');
        const container = document.getElementById('singleQuoteCardContainer');

        if (mobileSearchBar) mobileSearchBar.style.display = 'block';

        // 현재 열려 있는 분석 결과가 없으면 현재가 검색 대기 화면만 단독 표시 (자동 종목 조회 금지)
        const hasRenderedCard = isQuoteAnalysisOpen && container && container.children && container.children.length > 0;
        if (hasRenderedCard) {
            if (emptyGuide) emptyGuide.style.display = 'none';
            if (resultHeader) resultHeader.style.display = 'flex';
            if (container) container.style.display = 'block';
        } else {
            isQuoteAnalysisOpen = false;
            if (resultHeader) resultHeader.style.display = 'none';
            if (container) container.style.display = 'none';
            if (emptyGuide) emptyGuide.style.display = 'block';
        }
        return;
    }

    if (summarySec) summarySec.style.display = '';
    if (stockGrid) stockGrid.style.display = 'grid';
    if (navActionsGroup) navActionsGroup.style.display = 'flex';
    if (toolbarActions) toolbarActions.style.display = 'flex';
    if (portfolioView) portfolioView.style.display = 'block';
    if (qaView) qaView.style.display = 'none';
    if (eventLinkView) eventLinkView.style.display = 'none';

    currentAssetType = assetType;
    activeAssetCategory = assetType;

    if (assetType === 'STOCK') {
        const btn = document.getElementById('navStock');
        const mBtn = document.getElementById('mNavStock');
        if (btn) btn.classList.add('active');
        if (mBtn) mBtn.classList.add('active');
        const title = document.getElementById('currentDashboardTitle');
        if (title) title.innerHTML = '📊 개별종목 PORTFOLIO \u0026 TODAY ACTION';
    } else {
        const btn = document.getElementById('navEtf');
        const mBtn = document.getElementById('mNavEtf');
        if (btn) btn.classList.add('active');
        if (mBtn) mBtn.classList.add('active');
        const title = document.getElementById('currentDashboardTitle');
        if (title) title.innerHTML = '🧺 ETF PORTFOLIO \u0026 TODAY ACTION';
    }

    if (portfolioRenderCache[assetType]) {
        // 이미 로딩된 탭 데이터가 있으면 0ms 즉시 쾌속 전환 후 최신화
        renderPortfolioUI(portfolioRenderCache[assetType]);
        fetchPortfolioData(true);
    } else {
        // 캐시가 없으면 클릭 즉시 0초 반응 로딩 스피너 표출 후 조속 데이터 로딩
        if (stockGrid) {
            const assetLabel = assetType === 'ETF' ? 'ETF' : '개별주';
            stockGrid.innerHTML = `
                <div class="loading-box" style="grid-column: 1 / -1; padding: 40px 20px; text-align: center;">
                    <div style="font-size: 24px; margin-bottom: 8px;">🔎</div>
                    <div style="font-size: 14px; font-weight: 700; color: #38bdf8; margin-bottom: 4px;">${assetLabel} 포트폴리오 분석 중...</div>
                    <div style="font-size: 12px; color: #94a3b8;">실시간 수급 동향 및 TODAY ACTION 퀀트 신호를 분석하고 있습니다.</div>
                </div>
            `;
        }
        fetchPortfolioData(false);
    }
}
window.switchAssetType = switchAssetType;

function toggleCardAccordion(ticker) {
    const content = document.getElementById(`accordion-content-${ticker}`);
    const btnText = document.getElementById(`accordion-btn-text-${ticker}`);
    if (content) {
        const isHidden = window.getComputedStyle(content).display === 'none';
        if (isHidden) {
            content.style.display = 'block';
            if (btnText) btnText.innerText = '🔼 수급 & 점수 지표 접기';
        } else {
            content.style.display = 'none';
            if (btnText) btnText.innerText = '🔽 수급 & 점수 지표 펼치기';
        }
    }
}

// AI Q&A Stock / ETF Identification Engine Handlers
const DEFAULT_QA_SUMMARY = "이 종목의 수급, 기술적 상태, 재무현황, 기업가치, 주요 리스크를 종합적으로 분석해줘.";
let lastAutoQaTicker = null;

function runAutoQaSummary(force = false) {
    if (!currentQaTarget || !currentQaTarget.is_identified || !currentQaTarget.code) return;
    if (isQaSubmitting) return;

    // 배지 직접 클릭(force === true)이 아닌 자동 실행인 경우 동일 종목 중복 실행 방지
    if (!force && lastAutoQaTicker === currentQaTarget.code) return;

    lastAutoQaTicker = currentQaTarget.code;
    submitQaQuestion({ questionOverride: DEFAULT_QA_SUMMARY, isAutoSummary: true });
}
window.runAutoQaSummary = runAutoQaSummary;

function handleTargetBadgeClick(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!currentQaTarget || currentQaTarget.is_identified !== true) return;
    if (isQaSubmitting) return;
    runAutoQaSummary(true);
}
window.handleTargetBadgeClick = handleTargetBadgeClick;

let currentQaTarget = { name: "삼성전자", code: "005930", market: "KOSPI", asset_type: "STOCK", manager: "", is_identified: true };
let qaSearchDebounceTimer = null;

// F10B-3: Q&A 선택 종목 초기화 / Close 핸들러
function clearQaTargetContext(e) {
    if (e) {
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        if (typeof e.preventDefault === 'function') e.preventDefault();
    }

    // 1. Target 상태 초기화 (미식별 상태)
    currentQaTarget = { name: "", code: "", market: "", asset_type: "", manager: "", is_identified: false };
    lastAutoQaTicker = null; // F10B-3: 동일 종목 재선택 시 자동분석 duplicate guard 해제

    // 2. Target Badge 초기화 (종목 미선택 초기 상태)
    const badge = document.getElementById('qaTargetBadge');
    if (badge) {
        badge.innerHTML = `<span class="qa-badge-text">🔍 분석할 종목을 검색하세요</span>`;
        badge.style.borderColor = "#475569";
        badge.style.color = "#94a3b8";
        badge.style.cursor = "default";
        badge.removeAttribute("title");
        badge.onclick = null;
        badge.classList.remove('interactive');
        badge.classList.add('empty');
    }

    // 3. 검색창, 질문창, 후보군 리스트 초기화
    const tickerInput = document.getElementById('qaTickerInput');
    if (tickerInput) tickerInput.value = '';
    const questionText = document.getElementById('qaQuestionText');
    if (questionText) questionText.value = '';
    const candidateList = document.getElementById('qaCandidateList');
    if (candidateList) candidateList.style.display = 'none';

    // 4. 리포트 카드 숨김 및 모든 내부 상태 초기화
    const ansCard = document.getElementById('qaAnswerCard');
    if (ansCard) ansCard.style.display = 'none';

    const ansTitle = document.getElementById('ansTargetTitle');
    if (ansTitle) ansTitle.innerText = '종목 분석 리포트';

    const ansText = document.getElementById('ansText');
    if (ansText) ansText.innerText = '';

    const ansFacts = document.getElementById('ansFacts');
    if (ansFacts) ansFacts.innerHTML = '';

    const ansAnalysis = document.getElementById('ansAnalysis');
    if (ansAnalysis) ansAnalysis.innerHTML = '';

    const ansCaution = document.getElementById('ansCaution');
    if (ansCaution) ansCaution.innerText = '';

    const ansOpinion = document.getElementById('ansActionOpinion');
    if (ansOpinion) ansOpinion.innerText = '관망';

    const ansConf = document.getElementById('ansConfidence');
    if (ansConf) {
        ansConf.innerText = '대기';
        ansConf.className = 'conf-badge';
    }

    const appDataRow = document.getElementById('appDataRow');
    if (appDataRow) {
        appDataRow.innerHTML = `<span class="app-data-badge">📱 [앱 포트폴리오] 조회 대기</span>`;
    }

    const crossValBadge = document.getElementById('crossValStatusBadge');
    if (crossValBadge) {
        crossValBadge.className = 'cross-val-status-badge status-insufficient';
        crossValBadge.innerHTML = '🛡️ 종목을 선택하면 교차 검증이 진행됩니다.';
    }

    // 5. 뉴스, 공시, 인용 컨테이너 완전 초기화
    const newsSection = document.getElementById('qaNewsSection');
    if (newsSection) newsSection.style.display = 'none';
    const newsContainer = document.getElementById('qaNewsContainer');
    if (newsContainer) newsContainer.innerHTML = '';

    const officialContainer = document.getElementById('qaOfficialContainer');
    if (officialContainer) officialContainer.innerHTML = '';

    const citationContainer = document.getElementById('qaCitationContainer');
    if (citationContainer) citationContainer.innerHTML = '';

    // 6. Submit 진행 상태 해제 (안전장치)
    isQaSubmitting = false;
    const submitBtn = document.getElementById('btnQaSubmit');
    if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `⚡ AI 질문하기`;
        submitBtn.style.opacity = '1';
        submitBtn.style.cursor = 'pointer';
    }
    const quickPromptRow = document.querySelector('.quick-prompts-row');
    if (quickPromptRow) quickPromptRow.style.pointerEvents = 'auto';
}
window.clearQaTargetContext = clearQaTargetContext;

function setQaContext(name, code, market = "KOSPI", assetType = "STOCK", manager = "") {
    currentQaTarget = { name, code, market, asset_type: assetType, manager, is_identified: true };

    const badge = document.getElementById('qaTargetBadge');
    if (badge) {
        let labelHtml = '';
        let borderColor = '#38bdf8';
        let color = '#38bdf8';

        if (code === 'MARKET') {
            labelHtml = `🌐 <strong>[MACRO] ${name}</strong>`;
            borderColor = "#fbbf24";
            color = "#f59e0b";
        } else if (assetType === 'ETF') {
            labelHtml = `🧺 <strong>[ETF] ${name}</strong> (${code}) | 운용사: ${manager || '기타'}`;
            borderColor = "#a855f7";
            color = "#c084fc";
        } else {
            labelHtml = `📈 <strong>[${market}] ${name}</strong> (${code})`;
            borderColor = "#38bdf8";
            color = "#38bdf8";
        }

        // F10B-3: 종목 확정 시 Close 버튼(×) 포함 렌더링
        badge.innerHTML = `
            <span class="qa-badge-text">${labelHtml}</span>
            <button type="button" class="qa-target-close-btn" onclick="clearQaTargetContext(event)" title="종목 선택 해제 (초기화)" aria-label="종목 선택 해제">×</button>
        `;
        badge.style.borderColor = borderColor;
        badge.style.color = color;

        // F9D-R: 실제 선택 후 is_identified === true일 때만 클릭 가능 상태로 활성화
        if (currentQaTarget.is_identified === true) {
            badge.style.cursor = 'pointer';
            badge.setAttribute('title', '클릭하면 종합 리포트를 다시 조회합니다.');
            badge.onclick = handleTargetBadgeClick;
            badge.classList.remove('empty');
            badge.classList.add('interactive');
        } else {
            badge.style.cursor = 'default';
            badge.removeAttribute('title');
            badge.onclick = null;
            badge.classList.remove('interactive');
            badge.classList.add('empty');
        }
    }
    const title = document.getElementById('ansTargetTitle');
    if (title) {
        if (code === 'MARKET') {
            title.innerText = `[MACRO] 주요 시황 및 글로벌 동향 분석`;
        } else {
            title.innerText = `${name} (${code}) 수급 & 주가 동향 분석`;
        }
    }

    // 숨기기
    const listEl = document.getElementById('qaCandidateList');
    if (listEl) listEl.style.display = 'none';

    // 선택 완료 후 검색 입력창 초기화
    const inputEl = document.getElementById('qaTickerInput');
    if (inputEl) inputEl.value = '';

    // F9D: 종목/ETF 확정 선택 즉시 기본 근거 기반 종합리포트 자동 실행
    runAutoQaSummary(false);
}

function handleQaSearch(val) {
    if (qaSearchDebounceTimer) clearTimeout(qaSearchDebounceTimer);

    const listEl = document.getElementById('qaCandidateList');
    const badge = document.getElementById('qaTargetBadge');

    if (!val || !val.trim()) {
        if (listEl) listEl.style.display = 'none';
        if (!currentQaTarget.is_identified && currentQaTarget.name) {
            setQaContext(currentQaTarget.name, currentQaTarget.code, currentQaTarget.market, currentQaTarget.asset_type, currentQaTarget.manager);
        } else if (!currentQaTarget.is_identified) {
            // F10B-3: 종목이 해제된 상태에서 검색어를 지웠을 때는 초기 미선택 상태 유지
            if (badge) {
                badge.innerHTML = `<span class="qa-badge-text">🔍 분석할 종목을 검색하세요</span>`;
                badge.style.borderColor = "#475569";
                badge.style.color = "#94a3b8";
                badge.style.cursor = "default";
                badge.removeAttribute("title");
                badge.onclick = null;
                badge.classList.remove('interactive');
                badge.classList.add('empty');
            }
        }
        return;
    }

    // 검색어 변경 시 식별 미확정 상태로 전환 (Guardrail - Close 버튼 숨김)
    currentQaTarget.is_identified = false;
    if (badge) {
        badge.innerHTML = `<span class="qa-badge-text">⏳ 검색 선택 중...</span>`;
        badge.style.borderColor = "#f59e0b";
        badge.style.color = "#f59e0b";
        badge.style.cursor = 'default';
        badge.removeAttribute('title');
        badge.onclick = null;
        badge.classList.remove('interactive');
    }

    qaSearchDebounceTimer = setTimeout(async () => {
        try {
            const resp = await fetch(`/api/qna/search-target?query=${encodeURIComponent(val.trim())}`);
            if (!resp.ok) {
                if (listEl) {
                    listEl.innerHTML = `<div class="candidate-empty" style="padding: 12px; font-size: 12px; color: #ef4444; text-align: center;">⚠️ 검색을 불러오지 못했습니다. (서버 응답 오류: ${resp.status})</div>`;
                    listEl.style.display = 'block';
                }
                if (badge) {
                    badge.innerHTML = `<span class="qa-badge-text">⚠️ 검색 오류</span>`;
                    badge.style.borderColor = "#ef4444";
                    badge.style.color = "#ef4444";
                }
                return;
            }
            const data = await resp.json();
            renderCandidateList(data.candidates || []);
        } catch (e) {
            console.error("QnA search error:", e);
            if (listEl) {
                listEl.innerHTML = `<div class="candidate-empty" style="padding: 12px; font-size: 12px; color: #ef4444; text-align: center;">⚠️ 네트워크 연결 실패로 검색할 수 없습니다.</div>`;
                listEl.style.display = 'block';
            }
            if (badge) {
                badge.innerHTML = `<span class="qa-badge-text">⚠️ 네트워크 오류</span>`;
                badge.style.borderColor = "#ef4444";
                badge.style.color = "#ef4444";
            }
        }
    }, 200);
}

function renderCandidateList(candidates) {
    const listEl = document.getElementById('qaCandidateList');
    const badge = document.getElementById('qaTargetBadge');
    if (!listEl) return;

    // 🛡️ ticker 기준 중복 제거 Guardrail
    const seenTickers = new Set();
    const uniqueCandidates = (candidates || []).filter(c => {
        if (!c.ticker || seenTickers.has(c.ticker)) return false;
        seenTickers.add(c.ticker);
        return true;
    });

    if (!uniqueCandidates || uniqueCandidates.length === 0) {
        listEl.innerHTML = `<div class="candidate-empty" style="padding: 12px; font-size: 12px; color: #94a3b8; text-align: center;">🔍 일치하는 종목/ETF 결과가 없습니다.</div>`;
        listEl.style.display = 'block';
        if (badge) {
            badge.innerHTML = `<span class="qa-badge-text">⚠️ 검색 결과 없음</span>`;
            badge.style.borderColor = "#64748b";
            badge.style.color = "#94a3b8";
        }
        return;
    }

    if (badge) {
        badge.innerHTML = `<span class="qa-badge-text">🔍 결과 (${uniqueCandidates.length}건) - 종목 선택 필요</span>`;
        badge.style.borderColor = "#38bdf8";
        badge.style.color = "#38bdf8";
    }

    let html = '';
    uniqueCandidates.forEach(c => {
        const isEtf = c.asset_type === 'ETF';
        const badgeClass = isEtf ? 'candidate-badge-etf' : 'candidate-badge-stock';
        const typeLabel = isEtf ? `ETF (${c.manager || '운용사'})` : (c.market || 'KOSPI');

        // Escape quotes
        const safeName = (c.name || '').replace(/'/g, "\\'");
        const safeManager = (c.manager || '').replace(/'/g, "\\'");

        html += `
            <div class="candidate-item" onclick="setQaContext('${safeName}', '${c.ticker}', '${c.market}', '${c.asset_type}', '${safeManager}')">
                <div class="candidate-name">${c.name} <span style="font-weight: normal; color: #94a3b8; font-size: 11px;">(${c.ticker})</span></div>
                <div class="candidate-meta">
                    <span class="${badgeClass}">${typeLabel}</span>
                </div>
            </div>
        `;
    });

    listEl.innerHTML = html;
    listEl.style.display = 'block';
}

// 외부 클릭 시 candidate list 자동 닫기
document.addEventListener('click', (e) => {
    const listEl = document.getElementById('qaCandidateList');
    const searchBox = document.querySelector('.context-search-box');
    if (listEl && searchBox && !searchBox.contains(e.target)) {
        listEl.style.display = 'none';
    }
});

let isQaSubmitting = false;

function selectQuickPrompt(promptText) {
    if (isQaSubmitting) return;

    if (!currentQaTarget || !currentQaTarget.is_identified || !currentQaTarget.code) {
        alert('먼저 분석할 종목 또는 ETF를 선택하세요.');
        const inputEl = document.getElementById('qaTickerInput');
        if (inputEl) inputEl.focus();
        return;
    }

    const txtArea = document.getElementById('qaQuestionText');
    if (txtArea) {
        txtArea.value = promptText;
    }
    submitQaQuestion();
}

async function submitQaQuestion(options = {}) {
    if (isQaSubmitting) return;

    // 🛡️ CRITICAL GUARDRAIL: 확실하게 종목이 식별되지 않으면 질문 전송 차단
    if (!currentQaTarget || !currentQaTarget.is_identified || !currentQaTarget.code) {
        alert('먼저 분석할 종목 또는 ETF를 선택하세요.');
        const inputEl = document.getElementById('qaTickerInput');
        if (inputEl) inputEl.focus();
        return;
    }

    const questionOverride = options && options.questionOverride;
    const isAutoSummary = options && options.isAutoSummary;

    const txtArea = document.getElementById('qaQuestionText');
    const question = questionOverride || (txtArea ? txtArea.value.trim() : '');
    if (!question) {
        alert('질문을 입력해주거나 추천 질문을 선택해주세요.');
        return;
    }

    // 식별 완료된 정보로 답변 헤더 갱신
    let detailLabel = "";
    if (currentQaTarget.code === 'MARKET') {
        detailLabel = `[MACRO] 전체 시황 및 글로벌 동향`;
    } else {
        detailLabel = currentQaTarget.asset_type === 'ETF' ? `[ETF] ${currentQaTarget.name} (${currentQaTarget.code}) | 운용사: ${currentQaTarget.manager}` : `[${currentQaTarget.market}] ${currentQaTarget.name} (${currentQaTarget.code})`;
    }

    const ansTitle = document.getElementById('ansTargetTitle');
    if (ansTitle) ansTitle.innerText = `${detailLabel} Q&A 근거 기반 종합 리포트`;
    const ansText = document.getElementById('ansText');
    if (ansText) {
        if (isAutoSummary) {
            ansText.innerText = `'${currentQaTarget.name}' 종합 분석(수급·기술·재무·기업가치·리스크) 근거 수집 및 분석을 진행 중입니다...`;
        } else {
            ansText.innerText = `'${question}' 질문에 대한 근거 수집 및 분석을 진행 중입니다...`;
        }
    }

    const appDataRowEl = document.getElementById('appDataRow');
    if (appDataRowEl) {
        appDataRowEl.innerHTML = `<span class="app-data-badge">📱 [앱 포트폴리오] 조회 중...</span>`;
    }

    // F9D: 리포트 카드 로딩 상태 즉시 노출
    const ansCard = document.getElementById('qaAnswerCard');
    if (ansCard) ansCard.style.display = 'block';

    // 로딩 상태 및 중복 submit 방지
    isQaSubmitting = true;
    const submitBtn = document.getElementById('btnQaSubmit');
    const origBtnHtml = submitBtn ? submitBtn.innerHTML : '';
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = `<span>⏳</span><span>분석 중...</span>`;
        submitBtn.style.opacity = '0.6';
        submitBtn.style.cursor = 'not-allowed';
    }
    const quickPromptRow = document.querySelector('.quick-prompts-row');
    if (quickPromptRow) quickPromptRow.style.pointerEvents = 'none';

    try {
        // F9C: /api/qna/answer 단일 호출로 통합 (News/DART 중복 호출 완전 제거)
        await fetchAndRenderGroundedAnswer(currentQaTarget.code, currentQaTarget.name, question, currentQaTarget.asset_type, currentQaTarget.manager || '');
    } finally {
        isQaSubmitting = false;
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = origBtnHtml;
            submitBtn.style.opacity = '1';
            submitBtn.style.cursor = 'pointer';
        }
        if (quickPromptRow) quickPromptRow.style.pointerEvents = 'auto';
    }
}

async function fetchAndRenderQaNews(ticker, name, query) {
    const container = document.getElementById('qaNewsContainer');
    if (!container) return;

    container.innerHTML = `<div class="loading-box" style="padding: 12px; font-size: 13px;">🔎 '${name}' 최신 뉴스를 실시간 검색 및 분류 중입니다...</div>`;

    try {
        const resp = await fetch(`/api/qna/news?ticker=${encodeURIComponent(ticker)}&name=${encodeURIComponent(name)}&query=${encodeURIComponent(query)}`);
        if (!resp.ok) throw new Error("뉴스 API 응답 실패");
        const data = await resp.json();

        // 🛡️ 실패 예외 처리 Guardrail: 수급 실패 시 임의 내용 주작 금지
        if (data.status !== "success" || !data.items || data.items.length === 0) {
            container.innerHTML = `<div style="padding: 16px; font-size: 13px; color: #ef4444; text-align: center; background: rgba(239, 68, 68, 0.1); border-radius: 8px;">⚠️ 뉴스 검색에 실패했습니다. (최신 관련 뉴스 데이터가 없거나 수집 지연)</div>`;
            return;
        }

        renderQaNewsItems(data.items);
    } catch (e) {
        console.error("News fetch error:", e);
        container.innerHTML = `<div style="padding: 16px; font-size: 13px; color: #ef4444; text-align: center; background: rgba(239, 68, 68, 0.1); border-radius: 8px;">⚠️ 뉴스 검색에 실패했습니다.</div>`;
    }
}

function renderQaNewsSection(items) {
    const sectionEl = document.getElementById('qaNewsSection');
    const container = document.getElementById('qaNewsContainer');
    if (!container) return;

    if (sectionEl) sectionEl.style.display = 'block';

    if (!items || items.length === 0) {
        container.innerHTML = `<div style="padding: 18px 12px; font-size: 13px; color: #94a3b8; text-align: center; background: rgba(255, 255, 255, 0.02); border: 1px dashed rgba(255, 255, 255, 0.08); border-radius: 8px;">현재 확인된 최신 뉴스가 없습니다.</div>`;
        return;
    }

    let html = '';
    items.forEach(item => {
        const impIcon = item.importance === '매우 중요' ? '🔥 매우 중요' : (item.importance === '중요' ? '⭐ 중요' : '📌 일반');
        const dupeBadge = item.duplicate_count > 1 ? `<span class="news-duplicate-tag">📰 외 ${item.duplicate_count - 1}개 매체 중복 보도</span>` : '';

        html += `
            <div class="news-card-item">
                <div class="news-card-header">
                    <div class="news-tags-group">
                        <span class="news-cat-badge cat-${item.category || '일반'}">${item.category || '일반'}</span>
                        ${dupeBadge}
                    </div>
                    <span class="news-imp-badge">${impIcon}</span>
                </div>
                <div class="news-card-title">
                    <a href="${item.url || '#'}" target="_blank" rel="noopener noreferrer">${item.title}</a>
                </div>
                <div class="news-card-summary">${item.summary || '상세 내용 없음'}</div>
                <div class="news-card-footer">
                    <span>출처: ${item.source || '금융뉴스'}</span>
                    <span>발행일: ${item.pub_date || '-'}</span>
                </div>
            </div>
        `;
    });

    container.innerHTML = html;
}

function renderQaNewsItems(items) {
    renderQaNewsSection(items);
}

// ─────────────────────────────────────────────────────────────
// STEP 4 — 공식자료 API 호출 및 렌더링
// ─────────────────────────────────────────────────────────────

async function fetchAndRenderOfficialDocs(ticker, name, query, assetType = 'STOCK', manager = '') {
    const container = document.getElementById('qaOfficialContainer');
    if (!container) return;

    container.innerHTML = `<div class="loading-box" style="padding: 12px; font-size: 13px;">📋 '${name}' 공식자료 검색 중... (DART · 정부기관 · ETF 운용사)</div>`;

    try {
        const params = new URLSearchParams({
            ticker: ticker,
            name: name,
            query: query,
            asset_type: assetType,
            manager: manager
        });
        const resp = await fetch(`/api/qna/official?${params.toString()}`);
        if (!resp.ok) throw new Error("공식자료 API 응답 실패");
        const data = await resp.json();

        // 🛡️ 실패 예외 처리 Guardrail
        if (data.status !== "success" || !data.items || data.items.length === 0) {
            container.innerHTML = `<div style="padding: 16px; font-size: 13px; color: #f59e0b; text-align: center; background: rgba(245, 158, 11, 0.08); border-radius: 8px;">⚠️ 공식자료 검색에 실패했습니다. (DART 또는 정부기관 자료를 직접 확인해주세요)</div>`;
            return;
        }

        renderOfficialDocItems(data.items, data.intent);
    } catch (e) {
        console.error("Official docs fetch error:", e);
        container.innerHTML = `<div style="padding: 16px; font-size: 13px; color: #f59e0b; text-align: center; background: rgba(245, 158, 11, 0.08); border-radius: 8px;">⚠️ 공식자료 검색에 실패했습니다.</div>`;
    }
}

function renderOfficialDocItems(items, intent) {
    const container = document.getElementById('qaOfficialContainer');
    if (!container) return;

    // 출처 타입별 아이콘/라벨 매핑
    const sourceConfig = {
        'DART': { icon: '🏛️', label: 'DART', cssClass: 'type-DART' },
        '정부기관': { icon: '🏢', label: '정부', cssClass: 'type-gov' },
        'ETF운용사': { icon: '📦', label: 'ETF', cssClass: 'type-etf' },
    };

    let html = '';
    items.forEach(item => {
        const src = sourceConfig[item.source_type] || { icon: '📄', label: 'DOC', cssClass: 'type-DART' };

        html += `
            <div class="official-card-item">
                <div class="official-source-badge ${src.cssClass}">
                    <span class="official-source-icon">${src.icon}</span>
                    <span class="official-source-label">${src.label}</span>
                </div>
                <div class="official-card-body">
                    <div class="official-card-meta">
                        <span class="official-doc-type-badge">${item.doc_type || '공시'}</span>
                        <span class="official-institution">${item.institution}</span>
                        <span class="official-pub-date">📅 ${item.pub_date}</span>
                    </div>
                    <div class="official-card-title">
                        <a href="${item.url}" target="_blank" rel="noopener noreferrer">${item.title}</a>
                    </div>
                    <div class="official-card-summary">${item.summary || ''}</div>
                </div>
            </div>
        `;
    });

    container.innerHTML = html;
}

// ─────────────────────────────────────────────────────────────
// STEP 5 — 출처 및 인용 시스템 (Citations System) Handlers
// ─────────────────────────────────────────────────────────────

async function fetchAndRenderCitations(ticker, name, query, assetType = 'STOCK', manager = '') {
    const container = document.getElementById('qaCitationContainer');
    if (!container) return;

    container.innerHTML = `<div class="loading-box" style="padding: 12px; font-size: 13px;">📌 '${name}' 근거자료 및 출처 인용 목록을 생성 중입니다...</div>`;

    try {
        const params = new URLSearchParams({
            ticker: ticker,
            name: name,
            query: query,
            asset_type: assetType,
            manager: manager
        });
        const resp = await fetch(`/api/qna/citations?${params.toString()}`);
        if (!resp.ok) throw new Error("Citation API 응답 실패");
        const data = await resp.json();

        if (data.status !== "success" || !data.citations || data.citations.length === 0) {
            container.innerHTML = `<div style="padding: 14px; font-size: 13px; color: #94a3b8; text-align: center; background: rgba(148, 163, 184, 0.08); border-radius: 8px;">📌 검증 가능한 출처 자료가 없습니다. (수집된 원문 검색 결과 미존재)</div>`;
            return;
        }

        renderCitationItems(data.citations);
        attachInlineCitationsToAnswer(data.citations);
    } catch (e) {
        console.error("Citations fetch error:", e);
        container.innerHTML = `<div style="padding: 14px; font-size: 13px; color: #f59e0b; text-align: center; background: rgba(245, 158, 11, 0.08); border-radius: 8px;">⚠️ 출처 인용 목록 생성 중 오류가 발생했습니다.</div>`;
    }
}

function renderCitationItems(citations) {
    const container = document.getElementById('qaCitationContainer');
    if (!container) return;

    const relConfig = {
        '매우 높음': { css: 'very-high', label: '🛡️ 매우 높음 (공식/공시)' },
        '높음': { css: 'high', label: '⭐ 높음 (주요 언론)' },
        '중간': { css: 'medium', label: '📌 중간 (일반 언론)' },
        '참고': { css: 'reference', label: '💡 참고 (커뮤니티/기타)' }
    };

    let html = '';
    citations.forEach((cit, idx) => {
        const num = idx + 1;
        const rel = relConfig[cit.reliability] || { css: 'medium', label: cit.reliability };

        // 주요 기관 및 플랫폼일 경우 메인 홈페이지 바로가기 URL 매핑
        let mainHomeUrl = '';
        if (cit.publisher.includes('금융위원회')) mainHomeUrl = 'https://www.fsc.go.kr';
        else if (cit.publisher.includes('금융감독원')) mainHomeUrl = 'https://www.fss.or.kr';
        else if (cit.publisher.includes('한국은행')) mainHomeUrl = 'https://www.bok.or.kr';
        else if (cit.publisher.includes('saveticker') || cit.publisher.includes('SAVE')) mainHomeUrl = 'https://saveticker.com';
        else if (cit.publisher.includes('SEIBro') || cit.publisher.includes('세이브로')) mainHomeUrl = 'https://seibro.or.kr';
        else if (cit.publisher.includes('Investing') || cit.publisher.includes('인베스팅')) mainHomeUrl = 'https://kr.investing.com';
        else if (cit.publisher.includes('연합뉴스')) mainHomeUrl = 'https://www.yna.co.kr';

        html += `
            <div class="citation-card-item" id="cit-item-${num}">
                <div class="cit-num-badge">[${num}]</div>
                <div class="cit-content-body">
                    <div class="cit-meta-row">
                        <span class="cit-type-badge cit-type-${cit.source_type}">${cit.source_type}</span>
                        <span class="cit-publisher">${cit.publisher}</span>
                        <span class="rel-badge ${rel.css}">${rel.label}</span>
                        <span class="cit-pub-date">📅 ${cit.published_at}</span>
                    </div>
                    <div class="cit-title-row" style="display:flex; align-items:center; justify-content:space-between; gap:10px;">
                        <a href="${cit.url}" target="_blank" rel="noopener noreferrer" class="cit-title-link">
                            ${cit.title} 🔗
                        </a>
                        ${mainHomeUrl ? `<a href="${mainHomeUrl}" target="_blank" rel="noopener noreferrer" style="font-size:12px; font-weight:600; color:#34d399; background:rgba(16,185,129,0.15); padding:3px 8px; border-radius:4px; text-decoration:none; white-space:nowrap; border:1px solid #10b981;">🏛️ 메인 홈페이지 (로그인) 🔗</a>` : ''}
                    </div>
                    ${cit.summary ? `<div class="cit-summary-text">${cit.summary}</div>` : ''}
                </div>
            </div>
        `;
    });

    container.innerHTML = html;
}

function attachInlineCitationsToAnswer(citations) {
    const ansTextEl = document.getElementById('ansText');
    if (!ansTextEl || citations.length === 0) return;

    let inlineBadges = '';
    const maxInline = Math.min(citations.length, 3);
    for (let i = 1; i <= maxInline; i++) {
        inlineBadges += `<a class="cite-badge" href="#cit-item-${i}" title="${citations[i - 1].publisher}: ${citations[i - 1].title}">[${i}]</a>`;
    }

    const baseText = ansTextEl.innerText;
    // 중복 부착 방지
    if (!baseText.includes('[1]')) {
        ansTextEl.innerHTML = `${baseText} ${inlineBadges}`;
    }
}

// ─────────────────────────────────────────────────────────────
// STEP 6 — 근거 기반 금융 Q&A LLM 파이프라인 핸들러
// ─────────────────────────────────────────────────────────────

async function fetchAndRenderGroundedAnswer(ticker, name, query, assetType = 'STOCK', manager = '') {
    const ansTextEl = document.getElementById('ansText');
    const ansFactsEl = document.getElementById('ansFacts');
    const ansAnalysisEl = document.getElementById('ansAnalysis');
    const ansCautionEl = document.getElementById('ansCaution');
    const ansOpinionEl = document.getElementById('ansActionOpinion');
    const ansConfEl = document.getElementById('ansConfidence');
    const crossValBadgeEl = document.getElementById('crossValStatusBadge');
    const appDataRowEl = document.getElementById('appDataRow');

    try {
        const params = new URLSearchParams({
            ticker: ticker,
            name: name,
            query: query,
            asset_type: assetType,
            manager: manager
        });
        const resp = await fetch(`/api/qna/answer?${params.toString()}`);
        if (!resp.ok) throw new Error("Q&A 종합 답변 API 호출 실패");
        const data = await resp.json();

        // F9B: 응답 성공 시에만 리포트 카드 노출
        const ansCard = document.getElementById('qaAnswerCard');
        if (ansCard) {
            ansCard.style.display = 'block';
        }

        // 0. STEP 8 앱 보유 포트폴리오 데이터 배지
        if (appDataRowEl && data.app_user_data) {
            const ud = data.app_user_data;
            if (ud.has_user_stock) {
                const retClass = ud.return_rate >= 0 ? "profit" : "loss";
                const sign = ud.return_rate >= 0 ? "+" : "";
                appDataRowEl.innerHTML = `
                    <span class="app-data-item owned">📱 보유 종목 (${ud.quantity.toLocaleString()}주)</span>
                    <span class="app-data-item">평단가: ${ud.avg_price.toLocaleString()}원</span>
                    <span class="app-data-item ${retClass}">수익률: ${sign}${ud.return_rate.toFixed(2)}% (${sign}${ud.profit_loss.toLocaleString()}원)</span>
                `;
            } else {
                appDataRowEl.innerHTML = `
                    <span class="app-data-item unowned">📱 [앱 데이터] ${ud.message || "현재 해당 보유 포트폴리오 데이터를 사용할 수 없습니다."}</span>
                `;
            }
        }

        // 1. 3단계 신뢰도 배지 (높음, 중간, 낮음)
        if (ansConfEl) {
            const grade = data.reliability_grade || "중간";
            ansConfEl.innerText = grade;
            if (grade === "높음") ansConfEl.className = "conf-badge high";
            else if (grade === "중간") ansConfEl.className = "conf-badge medium";
            else ansConfEl.className = "conf-badge low";
        }

        // 2. STEP 7 교차검증 상태 배지
        if (crossValBadgeEl && data.cross_validation) {
            const cv = data.cross_validation;
            if (cv.conflict_detected) {
                crossValBadgeEl.className = "cross-val-status-badge status-conflict";
                crossValBadgeEl.innerHTML = "⚠️ 자료 간 내용에 차이가 있습니다.";
            } else if (cv.is_insufficient) {
                crossValBadgeEl.className = "cross-val-status-badge status-insufficient";
                crossValBadgeEl.innerHTML = "⚠️ 확인된 자료가 부족하여 확정적으로 판단하기 어렵습니다.";
            } else {
                crossValBadgeEl.className = "cross-val-status-badge status-success";
                crossValBadgeEl.innerHTML = `🛡️ 독립 출처 교차 검증 완료 (일치)`;
            }
        }

        // 3. 보조 의견 배지
        if (ansOpinionEl) {
            ansOpinionEl.innerText = data.action_opinion || "관망";
        }

        // 2. 핵심 답변 (Executive Summary)
        if (ansTextEl) {
            ansTextEl.innerText = data.executive_summary || "현재 확인 가능한 신뢰할 수 있는 자료만으로는 판단하기 어렵습니다.";
        }

        // 3. 확인된 사실 (Verified Facts) - AI의 해석과 절대로 섞지 않음
        if (ansFactsEl) {
            if (data.verified_facts && data.verified_facts.length > 0) {
                let factsHtml = '';
                data.verified_facts.forEach(f => {
                    factsHtml += `<li>${f}</li>`;
                });
                ansFactsEl.innerHTML = factsHtml;
            } else {
                ansFactsEl.innerHTML = `<li>확인된 원문 Facts 데이터가 없습니다.</li>`;
            }
        }

        // 4. AI 분석 (AI Quantitative Analysis)
        if (ansAnalysisEl) {
            if (data.ai_analysis) {
                const formattedAnalysis = data.ai_analysis.split('\n').map(p => `<p>${p}</p>`).join('');
                ansAnalysisEl.innerHTML = formattedAnalysis;
            } else {
                ansAnalysisEl.innerHTML = `<p>데이터 부족으로 기술적/수급 분석을 생략합니다.</p>`;
            }
        }

        // 5. 불확실한 부분 및 리스크 (Uncertainties & Risk)
        if (ansCautionEl) {
            ansCautionEl.innerText = data.uncertainties || "확인 가능한 자료가 부족하여 불확실성이 존재합니다.";
        }

        // Citation 인용 연동
        if (data.citations && data.citations.length > 0) {
            renderCitationItems(data.citations);
            attachInlineCitationsToAnswer(data.citations);
        }

        // F9C: 단일 응답에서 news_items 및 official_items 렌더링
        renderQaNewsSection(data.news_items || []);
        if (data.official_items && data.official_items.length > 0) {
            renderOfficialDocItems(data.official_items, data.intent);
        }
    } catch (e) {
        console.error("Grounded Answer Fetch Error:", e);
        if (ansTextEl) ansTextEl.innerText = "현재 확인 가능한 신뢰할 수 있는 자료만으로는 판단하기 어렵습니다.";
        if (appDataRowEl) {
            appDataRowEl.innerHTML = `<span class="app-data-item unowned">📱 [앱 데이터] 일시적 조회 지연 (미보유 또는 통신 지연)</span>`;
        }
        renderQaNewsSection([]);
    }
}

const portfolioRenderCache = {};

// 3. 포트폴리오 데이터 전체 조회 및 렌더링
async function fetchPortfolioData(isBackground = false) {
    const grid = document.getElementById('stockGrid');
    const reqAssetType = (currentAssetType === 'ETF') ? 'ETF' : 'STOCK';
    try {
        const resp = await fetch(`/api/portfolio?asset_type=${reqAssetType}`);
        if (!resp.ok) throw new Error("포트폴리오 조회가 실패했습니다.");
        const contentType = resp.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) throw new Error("JSON 응답 형식이 아닙니다.");
        const resData = await resp.json();

        if (resData.status !== "success") {
            if (!isBackground && (currentAssetType === 'STOCK' || currentAssetType === 'ETF') && grid) {
                grid.innerHTML = `<div class="loading-box">포트폴리오 데이터를 불러올 수 없습니다.</div>`;
            }
            return;
        }

        const data = resData.data;
        portfolioRenderCache[reqAssetType] = data; // 캐시 보관
        if (currentAssetType === 'STOCK' || currentAssetType === 'ETF') {
            renderPortfolioUI(data);
        }

    } catch (e) {
        console.error(e);
        if (!isBackground && (currentAssetType === 'STOCK' || currentAssetType === 'ETF') && grid) {
            grid.innerHTML = `<div class="loading-box text-danger">서버 통신 중 오류가 발생했습니다: ${e.message}</div>`;
        }
    }
}

// ⚡ 15초 자동 타이머 전용 초경량 핀포인트 DOM 갱신 함수 (화면 깜빡임 0%, 속도 10배 향상)
async function updatePortfolioLivePricesOnly() {
    try {
        const resp = await fetch(`/api/portfolio/live-prices?asset_type=${currentAssetType}`);
        if (!resp.ok) return;
        const resData = await resp.json();
        if (resData.status !== "success" || !resData.items) return;

        const summary = resData.summary || {};

        // 1. 헤더 요약 정보 수치 핀포인트 갱신
        const investedElem = document.getElementById('totalInvested');
        if (investedElem && summary.total_invested != null) {
            investedElem.innerText = `${summary.total_invested.toLocaleString()} 원`;
        }

        const evalElem = document.getElementById('totalEval');
        if (evalElem && summary.total_eval != null) {
            evalElem.innerText = `${summary.total_eval.toLocaleString()} 원`;
        }

        const pl = summary.total_profit_loss || 0;
        const plElem = document.getElementById('totalProfitLoss');
        if (plElem) {
            plElem.innerText = `${pl >= 0 ? '+' : ''}${pl.toLocaleString()} 원`;
            plElem.className = `card-val ${pl > 0 ? 'text-success' : (pl < 0 ? 'text-danger' : '')}`;
        }

        const ret = summary.total_return_rate || 0;
        const retElem = document.getElementById('totalReturnRate');
        if (retElem) {
            retElem.innerText = `${ret >= 0 ? '+' : ''}${ret.toFixed(2)} %`;
            retElem.className = `card-val ${ret > 0 ? 'text-success' : (ret < 0 ? 'text-danger' : '')}`;
        }

        const todayPl = summary.today_profit_loss || 0;
        const todayElem = document.getElementById('todayProfitLoss');
        if (todayElem) {
            todayElem.innerText = `${todayPl >= 0 ? '+' : ''}${todayPl.toLocaleString()} 원`;
            todayElem.className = `card-val ${todayPl > 0 ? 'text-success' : (todayPl < 0 ? 'text-danger' : '')}`;
        }

        // 2. 각 종목 카드 핀포인트 수치 갱신 (DOM 재생성 없이 수치만 직격 업데이트)
        resData.items.forEach(item => {
            const cardElem = document.getElementById(`stock-card-${item.ticker}`);
            if (!cardElem) return;

            const curPriceVal = cardElem.querySelector('.cur-price-val');
            const evalAmountVal = cardElem.querySelector('.eval-amount-val');
            const returnRateVal = cardElem.querySelector('.return-rate-val');

            if (curPriceVal) curPriceVal.innerText = `${item.current_price.toLocaleString()}원`;
            if (evalAmountVal) evalAmountVal.innerText = `${item.eval_amount.toLocaleString()}원`;

            if (returnRateVal) {
                const plClass = item.ret > 0 ? 'profit' : (item.ret < 0 ? 'loss' : '');
                returnRateVal.className = `pg-val return-rate-val ${plClass}`;
                returnRateVal.innerText = `${item.ret >= 0 ? '+' : ''}${item.ret.toFixed(2)}% (${item.pl >= 0 ? '+' : ''}${item.pl.toLocaleString()}원)`;
            }

            // 모바일 리스트 바 수익률 칩 수치 갱신
            const mobileReturnBadge = cardElem.querySelector('.m-return-badge');
            if (mobileReturnBadge) {
                const plClass = item.ret > 0 ? 'profit' : (item.ret < 0 ? 'loss' : '');
                mobileReturnBadge.className = `m-return-badge ${plClass}`;
                mobileReturnBadge.innerText = `${item.ret >= 0 ? '+' : ''}${item.ret.toFixed(2)}%`;
            }
        });

        const lastUpdateElem = document.getElementById('lastUpdatedInfo');
        if (lastUpdateElem) {
            lastUpdateElem.innerText = `최신 업데이트: ${new Date().toLocaleTimeString('ko-KR')}`;
        }

    } catch (e) {
        console.warn("Live prices update failed:", e);
    }
}

// =========================================================
// 📊 Fundamental UI Integration (F7)
// =========================================================
function formatGrowthStatus(item) {
    if (!item) return '<span style="color:#64748b;">-</span>';
    const st = item.status;
    const dir = item.direction;
    const rate = item.raw_growth_rate != null ? `${item.raw_growth_rate > 0 ? '+' : ''}${item.raw_growth_rate}%` : '';

    let text = '-';
    let cls = '';
    if (st === 'TURNAROUND') {
        text = '흑자전환';
        cls = 'text-cyan';
    } else if (st === 'DEFICIT_CONTINUATION') {
        text = '적자 지속/축소';
        cls = 'text-warning';
    } else if (st === 'LOSS_WIDENING') {
        text = '적자 확대';
        cls = 'text-danger';
    } else if (st === 'DEFICIT_TURNAROUND') {
        text = '적자전환';
        cls = 'text-danger';
    } else if (st === 'COMPARABLE') {
        if (dir === 'INCREASE') {
            text = '증가';
            cls = 'text-success';
        } else if (dir === 'DECREASE') {
            text = '감소';
            cls = 'text-danger';
        } else {
            text = '보합';
            cls = 'text-muted';
        }
    } else {
        text = '비교불가';
        cls = 'text-muted';
    }

    return rate ? `<span class="${cls}">${text} (${rate})</span>` : `<span class="${cls}">${text}</span>`;
}

function formatFundWon(val) {
    if (val == null || isNaN(val)) return '미제공';
    const num = Math.round(val);
    if (Math.abs(num) >= 10000) {
        const jo = Math.floor(Math.abs(num) / 10000);
        const eok = Math.abs(num) % 10000;
        const sign = num < 0 ? '-' : '';
        return `${sign}${jo}조 ${eok > 0 ? eok.toLocaleString() + '억' : ''}원`;
    }
    return `${num.toLocaleString()}억원`;
}

function renderFundamentalStateCardHTML(fs, titleText = '📊 재무 상태') {
    if (!fs) return '';

    if (fs.data_state === 'NOT_APPLICABLE' || fs.asset_type === 'ETF') {
        return `
            <div class="single-quote-fund-section" style="background: rgba(30, 41, 59, 0.4); border-color: rgba(255, 255, 255, 0.08); height: 100%; display: flex; flex-direction: column;">
                <div style="font-size: 12.5px; font-weight: 800; color: #38bdf8; margin-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,0.06); padding-bottom: 6px;">
                    ${titleText}
                </div>
                <div style="font-size: 12px; color: #94a3b8; display: flex; align-items: center; gap: 6px; flex: 1; padding: 12px 0;">
                    <span>ℹ️</span> <span>ETF는 기업 재무평가 대상이 아닙니다.</span>
                </div>
            </div>
        `;
    }

    if (fs.data_state === 'NO_FINANCE_DATA') {
        return `
            <div class="single-quote-fund-section" style="background: rgba(30, 41, 59, 0.4); border-color: rgba(255, 255, 255, 0.08); height: 100%; display: flex; flex-direction: column;">
                <div style="font-size: 12.5px; font-weight: 800; color: #38bdf8; margin-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,0.06); padding-bottom: 6px;">
                    ${titleText}
                </div>
                <div style="font-size: 12px; color: #94a3b8; display: flex; align-items: center; gap: 6px; flex: 1; padding: 12px 0;">
                    <span>ℹ️</span> <span>재무 데이터 미제공</span>
                </div>
            </div>
        `;
    }

    const earnings = fs.earnings_state || {};
    const profit = fs.profitability || {};
    const growth = fs.growth || {};
    const val = fs.valuation || {};
    const bs = fs.balance_sheet || {};
    const flags = fs.summary_flags || [];
    const period = earnings.fiscal_period ? `${earnings.fiscal_period} 결산` : '최근 확정 결산';

    let earningsBadge = '';
    if (earnings.status === 'PROFITABLE') {
        earningsBadge = '<span class="fund-badge fund-badge-green">흑자</span>';
    } else if (earnings.status === 'OPERATING_LOSS') {
        earningsBadge = '<span class="fund-badge fund-badge-red">영업적자</span>';
    } else if (earnings.status === 'NET_LOSS') {
        earningsBadge = '<span class="fund-badge fund-badge-red">순손실</span>';
    }

    const extraBadges = [];
    if (flags.includes('TURNAROUND_OPERATING_PROFIT')) {
        extraBadges.push('<span class="fund-badge fund-badge-cyan">흑자전환</span>');
    }
    if (flags.includes('NEGATIVE_ROE')) {
        extraBadges.push('<span class="fund-badge fund-badge-amber">음수 ROE</span>');
    }
    if (flags.includes('DECLINING_REVENUE')) {
        extraBadges.push('<span class="fund-badge fund-badge-rose">매출감소</span>');
    }
    if (flags.includes('PARTIAL_DATA')) {
        extraBadges.push('<span class="fund-badge fund-badge-gray">일부 재무지표 미제공</span>');
    }

    const roeVal = profit.roe && profit.roe.value != null ? `${profit.roe.value}%` : '미제공';
    const roeSign = profit.roe ? (profit.roe.sign === 'POSITIVE' ? '양수' : (profit.roe.sign === 'NEGATIVE' ? '음수' : (profit.roe.sign === 'ZERO' ? '0' : ''))) : '';
    const roeText = roeSign ? `${roeVal} (${roeSign})` : roeVal;

    const opmVal = profit.operating_margin && profit.operating_margin.value != null ? `${profit.operating_margin.value}%` : '미제공';
    const npmVal = profit.net_margin && profit.net_margin.value != null ? `${profit.net_margin.value}%` : '미제공';

    const perVal = val.per != null ? `${val.per}배` : '미제공';
    const pbrVal = val.pbr != null ? `${val.pbr}배` : '미제공';
    const debtVal = bs.debt_ratio != null ? `${bs.debt_ratio}%` : '미제공';

    return `
        <!-- 📌 기업 재무 상태 섹션 -->
        <div class="single-quote-fund-section">
            <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; border-bottom: 1px solid rgba(255,255,255,0.06); padding-bottom: 8px;">
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                    <h4 style="font-size: 12.5px; font-weight: 800; color: #38bdf8; margin: 0; display: flex; align-items: center; gap: 6px;">
                        ${titleText}
                    </h4>
                    <span style="font-size: 11px; color: #94a3b8; font-weight: 600;">(${period})</span>
                    ${earningsBadge}
                    ${extraBadges.join(' ')}
                </div>
            </div>

            <div class="sq-fund-grid">
                <div class="sq-fund-item">
                    <div class="sq-fund-lbl">매출액 (성장)</div>
                    <div class="sq-fund-val">${formatFundWon(earnings.revenue)}</div>
                    <div style="font-size: 11px; margin-top: 2px;">${formatGrowthStatus(growth.revenue)}</div>
                </div>

                <div class="sq-fund-item">
                    <div class="sq-fund-lbl">영업이익 (성장/상태)</div>
                    <div class="sq-fund-val">${formatFundWon(earnings.operating_profit)}</div>
                    <div style="font-size: 11px; margin-top: 2px;">${formatGrowthStatus(growth.operating_profit)}</div>
                </div>

                <div class="sq-fund-item">
                    <div class="sq-fund-lbl">당기순이익 (성장/상태)</div>
                    <div class="sq-fund-val">${formatFundWon(earnings.net_profit)}</div>
                    <div style="font-size: 11px; margin-top: 2px;">${formatGrowthStatus(growth.net_profit)}</div>
                </div>

                <div class="sq-fund-item">
                    <div class="sq-fund-lbl">ROE (자기자본이익률)</div>
                    <div class="sq-fund-val">${roeText}</div>
                </div>

                <div class="sq-fund-item">
                    <div class="sq-fund-lbl">이익률 (영업익 / 순익)</div>
                    <div class="sq-fund-val" style="font-size: 12.5px;">${opmVal} / ${npmVal}</div>
                </div>

                <div class="sq-fund-item">
                    <div class="sq-fund-lbl">PER / PBR / 부채비율</div>
                    <div class="sq-fund-val" style="font-size: 12px;">${perVal} / ${pbrVal} / ${debtVal}</div>
                </div>
            </div>
        </div>
    `;
}

function getStockFundamentalBadges(item) {
  try {
    const fs = item ? item.fundamental_state : null;
    if (!fs || fs.data_state !== 'SUCCESS') return '';

    const badges = [];
    const flags = fs.summary_flags || [];
    const earningsStatus = fs.earnings_state ? fs.earnings_state.status : '';

    if (flags.includes('TURNAROUND_OPERATING_PROFIT')) {
        badges.push('<span class="fund-badge fund-badge-cyan">흑자전환</span>');
    } else if (flags.includes('HAS_OPERATING_LOSS') || earningsStatus === 'OPERATING_LOSS') {
        badges.push('<span class="fund-badge fund-badge-red">영업적자</span>');
    } else if (earningsStatus === 'PROFITABLE') {
        badges.push('<span class="fund-badge fund-badge-green">흑자</span>');
    }

    if (badges.length < 2 && flags.includes('NEGATIVE_ROE')) {
        badges.push('<span class="fund-badge fund-badge-amber">음수 ROE</span>');
    } else if (badges.length < 2 && flags.includes('DECLINING_REVENUE')) {
        badges.push('<span class="fund-badge fund-badge-rose">매출감소</span>');
    } else if (badges.length < 2 && flags.includes('PARTIAL_DATA')) {
        badges.push('<span class="fund-badge fund-badge-gray">일부지표 미제공</span>');
    }

    return badges.join(' ');
  } catch (e) {
    console.warn('[F7] getStockFundamentalBadges skipped:', e);
    return '';
  }
}

function renderPortfolioFundamentalSummary(assessment, assetType) {
    const container = document.getElementById('portfolioFundamentalContainer');
    if (!container) return;

    if (!assessment || assetType === 'ETF' || assessment.status === 'NOT_APPLICABLE') {
        container.style.display = 'none';
        container.innerHTML = '';
        return;
    }

    container.style.display = 'block';

    const cov = assessment.coverage || {};
    const ss = assessment.state_summary || {};
    const earn = ss.earnings || {};
    const prof = ss.profitability || {};
    const flags = ss.flags || {};

    const profStock = earn.PROFITABLE || { count: 0, value_ratio: 0 };
    const lossStock = earn.OPERATING_LOSS || { count: 0, value_ratio: 0 };
    const negRoe = prof.negative_roe || { count: 0, value_ratio: 0 };
    const decRev = flags.DECLINING_REVENUE || { count: 0, value_ratio: 0 };
    const opTurn = flags.TURNAROUND_OPERATING_PROFIT || { count: 0, value_ratio: 0 };

    container.innerHTML = `
        <div class="portfolio-fundamental-card">
            <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; border-bottom: 1px solid rgba(255,255,255,0.08); padding-bottom: 8px;">
                <div style="display: flex; align-items: center; gap: 8px;">
                    <h3 style="font-size: 14.5px; font-weight: 800; color: #38bdf8; margin: 0; display: flex; align-items: center; gap: 6px;">
                        📊 포트폴리오 재무 현황
                    </h3>
                    <span style="font-size: 11.5px; color: #94a3b8; font-weight: 600;">(STOCK ${cov.stock_count || 0}종목 분석)</span>
                </div>
                <div style="font-size: 11.5px; color: #64748b;">
                    재무 커버리지: <strong style="color: #38bdf8;">${cov.coverage_by_count || 0}%</strong> (${cov.fundamental_success_count || 0}/${cov.stock_count || 0}종목)
                </div>
            </div>

            <!-- 6대 핵심 지표 (평가금액 비중 우선) -->
            <div class="pf-grid">
                <div class="pf-item">
                    <span class="pf-label">흑자기업 비중</span>
                    <span class="pf-val text-success">${profStock.value_ratio}%</span>
                    <span class="pf-sub">${profStock.count}개 종목</span>
                </div>
                <div class="pf-item">
                    <span class="pf-label">영업적자 비중</span>
                    <span class="pf-val text-danger">${lossStock.value_ratio}%</span>
                    <span class="pf-sub">${lossStock.count}개 종목</span>
                </div>
                <div class="pf-item">
                    <span class="pf-label">음수 ROE 비중</span>
                    <span class="pf-val text-warning">${negRoe.value_ratio}%</span>
                    <span class="pf-sub">${negRoe.count}개 종목</span>
                </div>
                <div class="pf-item">
                    <span class="pf-label">매출 감소 비중</span>
                    <span class="pf-val text-danger">${decRev.value_ratio}%</span>
                    <span class="pf-sub">${decRev.count}개 종목</span>
                </div>
                <div class="pf-item">
                    <span class="pf-label">영업익 흑자전환 비중</span>
                    <span class="pf-val text-cyan">${opTurn.value_ratio}%</span>
                    <span class="pf-sub">${opTurn.count}개 종목</span>
                </div>
                <div class="pf-item">
                    <span class="pf-label">재무 데이터 커버리지</span>
                    <span class="pf-val text-cyan">${cov.coverage_by_value || 0}%</span>
                    <span class="pf-sub">평가금액 기준</span>
                </div>
            </div>
        </div>
    `;
}

// 포트폴리오 UI 전체 렌더링 함수
function renderPortfolioUI(data) {
    const grid = document.getElementById('stockGrid');
    if (!data) return;

    currentPortfolioData = data;

    // 헤더 요약 정보 업데이트
    const summary = data.summary || {};
    const investedElem = document.getElementById('totalInvested');
    if (investedElem) investedElem.innerText = `${summary.total_invested ? summary.total_invested.toLocaleString() : 0} 원`;

    const evalElem = document.getElementById('totalEval');
    if (evalElem) evalElem.innerText = `${summary.total_eval ? summary.total_eval.toLocaleString() : 0} 원`;

    const pl = summary.total_profit_loss || 0;
    const plElem = document.getElementById('totalProfitLoss');
    if (plElem) {
        plElem.innerText = `${pl >= 0 ? '+' : ''}${pl.toLocaleString()} 원`;
        plElem.className = `card-val ${pl > 0 ? 'text-success' : (pl < 0 ? 'text-danger' : '')}`;
    }

    const ret = summary.total_return_rate || 0;
    const retElem = document.getElementById('totalReturnRate');
    if (retElem) {
        retElem.innerText = `${ret >= 0 ? '+' : ''}${ret.toFixed(2)} %`;
        retElem.className = `card-val ${ret > 0 ? 'text-success' : (ret < 0 ? 'text-danger' : '')}`;
    }

    const todayPl = summary.today_profit_loss || 0;
    const todayElem = document.getElementById('todayProfitLoss');
    if (todayElem) {
        todayElem.innerText = `${todayPl >= 0 ? '+' : ''}${todayPl.toLocaleString()} 원`;
        todayElem.className = `card-val ${todayPl > 0 ? 'text-success' : (todayPl < 0 ? 'text-danger' : '')}`;
    }

    // 위험 분석 및 업종 태그
    const analysis = data.analysis || {};
    const risk = analysis.risk_concentration || {};
    const riskBadge = document.getElementById('riskLevelBadge');
    if (riskBadge) {
        riskBadge.innerText = risk.level || 'LOW';
        riskBadge.className = `risk-badge ${risk.level || 'LOW'}`;
    }
    const riskDescElem = document.getElementById('riskDesc');
    if (riskDescElem) riskDescElem.innerText = risk.description || '포트폴리오 비중이 분산되어 있습니다.';

    const sectorBox = document.getElementById('sectorInfo');
    if (sectorBox) {
        sectorBox.innerHTML = '';
        const sectorWeights = analysis.sector_weights || {};
        for (const [sec, w] of Object.entries(sectorWeights)) {
            sectorBox.innerHTML += `<span class="sector-tag">${sec}: ${w}%</span>`;
        }
    }

    const lastUpdateElem = document.getElementById('lastUpdatedInfo');
    if (lastUpdateElem) lastUpdateElem.innerText = `최신 업데이트: ${new Date().toLocaleTimeString('ko-KR')}`;

    // 포트폴리오 재무 현황 렌더링 (fail-safe: 재무 UI 오류가 기존 Portfolio 렌더를 중단시키지 않음)
    try {
        renderPortfolioFundamentalSummary(data.fundamental_assessment, data.asset_type);
    } catch (e) {
        console.warn('[F7] renderPortfolioFundamentalSummary skipped:', e);
        const fc = document.getElementById('portfolioFundamentalContainer');
        if (fc) { fc.style.display = 'none'; fc.innerHTML = ''; }
    }

    // 포트폴리오 비어있음 처리
    if (data.portfolio_empty || !data.items || data.items.length === 0) {
        if (grid) {
            grid.innerHTML = `
                <div class="loading-box">
                    등록된 종목이 없습니다. 우측 상단의 '+ 종목 추가' 버튼을 눌러 첫 보유 종목을 등록해보세요!
                </div>`;
        }
        return;
    }

    // 종목 카드 그리드 렌더링
    renderStockCards(data.items);
    updateSimSelectOptions(data.items);
}


// 📱 스마트폰 모바일 전용 종목명 카드 펼치기/접기 토글
function toggleMobileStockCard(ticker) {
    const wrapper = document.getElementById(`mobile-card-body-${ticker}`);
    const arrow = document.getElementById(`mobile-arrow-${ticker}`);
    if (!wrapper) return;

    const currentDisp = window.getComputedStyle(wrapper).display;
    if (currentDisp === 'none') {
        wrapper.style.display = 'block';
        if (arrow) arrow.classList.add('rotated');
    } else {
        wrapper.style.display = 'none';
        if (arrow) arrow.classList.remove('rotated');
    }
}
window.toggleMobileStockCard = toggleMobileStockCard;

// 4. 종목 카드 그리드 생성 (우측 상단 4가지 가격 항목: 현재가, 매입평균가, 총금액, 수익률)
function renderStockCards(items) {
    const grid = document.getElementById('stockGrid');

    // 만약 이미 종목 수가 같다면 DOM을 매번 전부 날리지 않고 부분 갱신하여 깜빡임 방지
    const existingCards = grid.querySelectorAll('.stock-card');
    const fullReRender = existingCards.length !== items.length;

    if (fullReRender) {
        grid.innerHTML = '';
    }

    items.forEach(item => {
        const pl = item.profit_loss || 0;
        const ret = item.return_rate || 0;
        const plClass = pl > 0 ? 'text-success' : (pl < 0 ? 'text-danger' : '');
        const prevPrice = previousStockPrices[item.ticker];
        const curPrice = item.current_price;
        const evalAmount = item.eval_amount || (curPrice * item.quantity);

        let flashClass = '';
        if (prevPrice !== undefined && prevPrice !== curPrice) {
            flashClass = curPrice > prevPrice ? 'price-up-flash' : 'price-down-flash';
        }
        previousStockPrices[item.ticker] = curPrice;

        const decisionMap = {
            'BUY': { label: '매수', class: 'BUY' },
            'AVERAGE': { label: '분할매수(물타기)', class: 'AVERAGE' },
            'HOLD': { label: '보유 (관망)', class: 'HOLD' },
            'TAKE PROFIT': { label: '일부 익절', class: 'TAKE_PROFIT' },
            'TAKE_PROFIT': { label: '일부 익절', class: 'TAKE_PROFIT' },
            'REDUCE': { label: '비중 축소', class: 'REDUCE' },
            'EXECUTION_BLOCKED': { label: '거래정지 (매매불가)', class: 'REDUCE' }
        };
        const actionObj = decisionMap[item.final_decision] || { label: item.final_decision || '보유', class: 'HOLD' };
        const tfInfo = formatTrendFilterInfo(item.trend_filter, item.original_decision, item.final_decision);

        const reasons = item.ai_reasons || ["수급 및 지지선 모니터링 필요"];
        const reasonsHtml = reasons.map(r => `<li style="list-style: none; position: relative; padding-left: 18px; margin-bottom: 5px; font-size: 12px; line-height: 1.5; word-break: keep-all; white-space: normal;"><span style="position: absolute; left: 0;">📌</span> ${r}</li>`).join('');

        if (!fullReRender) {
            const cardElem = document.getElementById(`stock-card-${item.ticker}`);
            if (cardElem) {
                const priceGrid = cardElem.querySelector('.stock-price-grid');
                const priceVal = cardElem.querySelector('.cur-price-val');
                const evalVal = cardElem.querySelector('.eval-amount-val');
                const retVal = cardElem.querySelector('.return-rate-val');
                const actionBadge = cardElem.querySelector('.today-action-hero-bar .action-badge');

                if (priceVal) priceVal.innerText = `${curPrice.toLocaleString()}원`;
                if (evalVal) evalVal.innerText = `${evalAmount.toLocaleString()}원`;
                if (retVal) {
                    retVal.className = `pg-val return-rate-val ${plClass}`;
                    retVal.innerText = `${ret >= 0 ? '+' : ''}${ret.toFixed(2)}% (${pl >= 0 ? '+' : ''}${pl.toLocaleString()}원)`;
                }
                if (actionBadge) {
                    actionBadge.className = `action-badge ${actionObj.class}`;
                    actionBadge.innerText = actionObj.label;
                }

                if (flashClass && priceGrid) {
                    priceGrid.classList.remove('price-up-flash', 'price-down-flash');
                    void priceGrid.offsetWidth;
                    priceGrid.classList.add(flashClass);
                }
                return;
            }
        }

        const marketVal = item.market || (item.asset_type === 'ETF' ? 'ETF' : 'KOSPI');
        const marketClass = marketVal.toLowerCase();

        const cardHtml = `
            <div class="stock-card" id="stock-card-${item.ticker}">
                <!-- ⚡ 카드 상세 본문 -->
                <div class="stock-card-body-wrapper" id="mobile-card-body-${item.ticker}">
                    
                    <!-- 1. 최상단 단일 통합 헤더 (2줄 구성) -->
                    <div class="stock-hero-header" style="margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,0.08);">
                        <!-- 1번째 줄: 종목명 (종목코드) + 실시간 수익률 % -->
                        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px;">
                            <h3 class="stock-hero-title" style="font-size: 16px; font-weight: 800; margin: 0; display: flex; align-items: center; gap: 6px;">
                                📱 ${item.name} <span class="stock-hero-code" style="font-size: 13px; font-weight: 600;">(${item.ticker})</span>
                            </h3>
                            <span class="m-return-badge ${plClass}" style="font-size: 12.5px; font-weight: 800; padding: 3px 10px; border-radius: 12px;">${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%</span>
                        </div>

                        <!-- 2번째 줄: KOSPI/ETF 배지 + 업종 배지 + 포트폴리오 비중 배지 + 재무 상태 배지 -->
                        <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                            <span class="market-tag ${marketClass}">${marketVal}</span>
                            <span class="sector-tag">${item.sector || '기타'}</span>
                            <span style="font-size: 11.5px; font-weight: 700; background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); padding: 2px 8px; border-radius: 12px;">비중 ${item.weight}%</span>
                            ${getStockFundamentalBadges(item)}
                        </div>
                    </div>

                    <!-- 2. 가로 1줄 투자현황 그리드 박스: 현재가 | 매입평균가 | 총금액 | 수익률(손익금액) -->
                    <div class="stock-price-grid clickable-price ${flashClass}" onclick="openStockHistoryModal('${item.ticker}', '${item.name}')" title="클릭 시 최근 6개월 추세선, 거래량, MFI 분석 차트 보기" style="margin-bottom: 12px;">
                        <div class="price-grid-item">
                            <span class="pg-label">현재가</span>
                            <span class="pg-val cur-price-val">${curPrice.toLocaleString()}원</span>
                        </div>
                        <div class="price-grid-item">
                            <span class="pg-label">매입평균가</span>
                            <span class="pg-val">${item.avg_price.toLocaleString()}원</span>
                        </div>
                        <div class="price-grid-item">
                            <span class="pg-label">총금액</span>
                            <span class="pg-val eval-amount-val">${evalAmount.toLocaleString()}원</span>
                        </div>
                        <div class="price-grid-item">
                            <span class="pg-label">수익률</span>
                            <span class="pg-val return-rate-val ${plClass}">${ret >= 0 ? '+' : ''}${ret.toFixed(2)}% (${pl >= 0 ? '+' : ''}${pl.toLocaleString()}원)</span>
                        </div>
                    </div>

                    <!-- 3. TODAY ACTION Highlight Badge & FFCS 점수 -->
                    <div class="today-action-hero-bar" style="margin-bottom: 10px;">
                        <div class="hero-action-left">
                            <span class="hero-action-title">⚡ TODAY ACTION</span>
                            ${formatEngineVersionBadge(item.engine_version)}
                            <span class="action-badge ${actionObj.class}">${actionObj.label}</span>
                        </div>
                        <div class="hero-action-right">
                            <span class="hero-ffcs-pill">FFCS: <strong>${item.ffcs_score != null ? item.ffcs_score : '-'}점</strong></span>
                        </div>
                    </div>

                    <!-- 4. 추세 진단 연동 바 -->
                    <div class="trend-filter-box" style="margin-bottom: 12px;">
                        <div class="trend-filter-header">
                            <div>
                                ${tfInfo.badgeHtml}
                                <span class="trend-filter-decision-diff">${tfInfo.diffText}</span>
                            </div>
                        </div>
                        <div class="trend-filter-reason-text">💡 <strong>추세 진단:</strong> ${tfInfo.reasonText}</div>
                    </div>

                    <!-- ⚡ 대제목 & 하이어라키 퀀트 리포트 컨테이너 -->
                    <div class="quant-report-container">
                        <!-- 대제목 바: AI 수급 & 투자 판단 근거 -->
                        <div class="quant-report-header">
                            <h4 class="quant-report-main-title">
                                🤖 AI 수급 & 투자 판단 근거
                            </h4>
                        </div>

                        <!-- 2컬럼 하위 분석 그리드 (좌: 1차 수급근거 / 우: 2차 매매타이밍) -->
                        <div class="card-body-grid">
                            <!-- 좌측: 1차 수급 & AI 종합 판단 근거 -->
                            <div class="quant-sub-section">
                                <div>
                                    <ul class="quant-hierarchy-ul" style="padding-left: 0; margin-top: 4px;">
                                        ${reasonsHtml}
                                    </ul>
                                </div>
                            </div>

                            <!-- 우측: 2차 매매 타이밍 보조지표 & 판정 사유 -->
                            ${renderTimingAnalysisHTML(item.timing_analysis)}
                        </div>
                    </div>

                    <!-- Footer -->
                    <div class="card-footer">
                        <button class="btn-detail" onclick="openDetailModal('${item.ticker}', '${item.name}', 'flow')">📈 수급 동향</button>
                        <div class="footer-action-btns">
                            <button class="btn-edit" onclick="openEditStockModal(${item.id}, '${item.name}', ${item.avg_price}, ${item.quantity}, '${item.buy_date || ''}', '${item.investment_purpose || '장기투자'}', '${item.sector || '기타'}')">✏️ 수정</button>
                            <button class="btn-delete" onclick="handleDeleteStock(${item.id}, '${item.name}')">삭제</button>
                        </div>
                    </div>
                </div>
            </div>
        `;
        grid.innerHTML += cardHtml;
    });
}

// 4. 상세 모달 및 차트 시각화
let currentDetailFlowData = null;
let currentInvestorBreakdownData = null;
let activeDetailTicker = null;

async function openDetailModal(ticker, name, focusSection = null) {
    const targetTickerStr = String(ticker);
    activeDetailTicker = targetTickerStr;

    // ⚡ 1. 사전 State 초기화: 이전 수급 객체가 재사용되지 않도록 초기화
    currentDetailFlowData = null;
    currentInvestorBreakdownData = null;
    const modalFundEl = document.getElementById('modalFundamentalSection');
    if (modalFundEl) modalFundEl.innerHTML = '';

    // ⚡ 2. 사전 Chart Destroy: 모달 오픈 즉시 이전 종목 차트 제거
    if (detailChartInstance) {
        try { detailChartInstance.destroy(); } catch (e) {}
        detailChartInstance = null;
    }
    if (typeof Chart !== 'undefined' && Chart.getChart) {
        const existingChart = Chart.getChart('stockDetailChart');
        if (existingChart) {
            try { existingChart.destroy(); } catch (e) {}
        }
    }

    const modal = document.getElementById('detailModal');
    modal.style.display = 'flex';

    // ⚡ 모달 스크롤 초기화
    const scrollContainer = modal.querySelector('.modal-body') || modal.querySelector('.modal-content');
    if (scrollContainer) {
        scrollContainer.scrollTop = 0;
    }

    document.getElementById('modalStockTitle').innerText = `${name} (${ticker}) 상세 수급 & 기술적 차트`;

    try {
        const resp = await fetch(`/api/decision/analyze?ticker=${ticker}`);
        if (activeDetailTicker !== targetTickerStr) return; // ⚡ Race Condition Guard

        if (!resp.ok) {
            if (activeDetailTicker !== targetTickerStr) return;
            if (modalFundEl) modalFundEl.innerHTML = '';
            document.getElementById('modalStockSub').innerText = "⚠️ 외국인·기관 수급 데이터를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.";
            renderDetailChart(null, null);
            return;
        }
        const resData = await resp.json();
        if (activeDetailTicker !== targetTickerStr) return; // ⚡ Race Condition Guard

        if (resData.status !== "success") {
            if (activeDetailTicker !== targetTickerStr) return;
            if (modalFundEl) modalFundEl.innerHTML = '';
            document.getElementById('modalStockSub').innerText = "⚠️ 외국인·기관 수급 데이터를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.";
            const compFlowTextEl = document.getElementById('compFlowText');
            if (compFlowTextEl) compFlowTextEl.innerHTML = "⚠️ 외국인·기관 수급 데이터를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.";
            const compTechTextEl = document.getElementById('compTechText');
            if (compTechTextEl) compTechTextEl.innerHTML = "지표 상태 조회 보류";
            const compSummaryTextEl = document.getElementById('compSummaryText');
            if (compSummaryTextEl) compSummaryTextEl.innerHTML = "수급/차트 분석 보류 중";

            const frgnElem = document.getElementById('detailForeignNetBuy');
            const instElem = document.getElementById('detailInstNetBuy');
            const concElem = document.getElementById('detailConcurrencyState');
            if (frgnElem) frgnElem.innerHTML = `<span style="color: #94a3b8;">- (데이터 없음)</span>`;
            if (instElem) instElem.innerHTML = `<span style="color: #94a3b8;">- (데이터 없음)</span>`;
            if (concElem) concElem.innerHTML = `<span style="color: #94a3b8;">⚠️ 수급 데이터 부족</span>`;

            renderDetailChart(null, null);
            return;
        }
        const data = resData.data;

        // ⚡ Live Sync: 상세 모달 실시간 응답 수신 시, 동일 ticker의 메인 카드가 DOM에 존재하면 동일 response로 동기화 갱신
        try {
            const targetTicker = resData.ticker || ticker;
            const targetName = resData.name || name;
            const safeTicker = String(targetTicker).replace(/'/g, "\\'");
            const mainCardEl = document.getElementById(`stock-card-quote-${safeTicker}`);
            if (mainCardEl) {
                renderSingleQuoteCard(data, targetTicker, targetName, resData.fundamental_state);
            }
        } catch (syncErr) {
            console.warn("[LiveSync] Main card sync warning:", syncErr);
        }

        const flow = data.flow_analysis || {};
        const tech = data.technical_analysis || {};
        const dec = data.decision || {};
        currentDetailFlowData = flow;
        currentInvestorBreakdownData = resData.investor_breakdown || null;

        document.getElementById('modalStockSub').innerText = `최근 종가: ${tech.latest_close ? tech.latest_close.toLocaleString() : '-'}원 | 지지선: ${tech.support_level ? tech.support_level.toLocaleString() : '-'}원 | 저항선: ${tech.resistance_level ? tech.resistance_level.toLocaleString() : '-'}원`;

        document.getElementById('modalActionTag').innerText = dec.decision || 'HOLD';
        document.getElementById('modalFfcs').innerText = flow.ffcs_score || 0;
        document.getElementById('modalBuyScore').innerText = dec.buy_score || 0;
        document.getElementById('modalSellScore').innerText = dec.sell_score || 0;
        document.getElementById('modalWaterScore').innerText = dec.watering_score || 0;

        const tfInfo = formatTrendFilterInfo(dec.trend_filter, dec.original_decision, dec.decision);
        const modalTfBox = document.getElementById('modalTrendFilterBox');
        if (modalTfBox) {
            modalTfBox.innerHTML = `
                <div class="trend-filter-box" style="margin-top: 10px; margin-bottom: 12px;">
                    <div class="trend-filter-header">
                        <div>
                            ${tfInfo.badgeHtml}
                            <span class="trend-filter-decision-diff">${tfInfo.diffText}</span>
                        </div>
                    </div>
                    <div class="trend-filter-reason-text">💡 <strong>추세 진단 사유:</strong> ${tfInfo.reasonText}</div>
                </div>
            `;
        }

        const reasonList = document.getElementById('modalReasonList');
        if (reasonList) {
            reasonList.innerHTML = '';
            (dec.ai_reasons || []).forEach(r => {
                reasonList.innerHTML += `<li>${r}</li>`;
            });
        }

        // 📊 수급 상세분석 탭 초기화 (기본 1일)
        selectFlowPeriod('1d');

        // 🏛️ 세부 수급 분석 탭 초기화 (기본 5일)
        selectBreakdownPeriod('5d');

        // 🤖 AI 투자판단 종합 리포트 (Comprehensive AI Report) 렌더링
        renderComprehensiveReport(resData);

        // 🔮 종합 수급·기술 지표 비교 분석 (Cross Analysis) 렌더링
        renderCrossAnalysis(resData.cross_analysis);

        // 📊 기업 재무 상태 섹션 렌더링 (F7R3: ① 재무 현황)
        if (modalFundEl) {
            try {
                modalFundEl.innerHTML = renderFundamentalStateCardHTML(resData.fundamental_state, '📊 ① 재무 현황');
            } catch (fe) {
                console.warn("[F7R-3] modalFundamentalSection render error:", fe);
                modalFundEl.innerHTML = '';
            }
        }

        renderDetailChart(flow, tech);

    } catch (e) {
        console.error(e);
    }
}

// 💡 단순 통합판단 1단계: 수급/기술/추세 해석 헬퍼 함수들 (엔진 보존형 UI/해석 전용)
function evalSubjectFlow(subjObj) {
    if (!subjObj || typeof subjObj !== 'object') return { isMissing: true };

    const getVal = (key) => {
        const item = subjObj[key];
        if (!item) return null;
        if (typeof item.net_buy === 'number' && !isNaN(item.net_buy)) return item.net_buy;
        if (item.direction === '매수') return 1;
        if (item.direction === '매도') return -1;
        if (item.direction === '보합') return 0;
        return null;
    };

    const v1d = getVal('1d');
    const v3d = getVal('3d');
    const v5d = getVal('5d');
    const v10d = getVal('10d');
    const v20d = getVal('20d');

    const vals = [v1d, v3d, v5d, v10d, v20d];
    if (vals.every(v => v === null)) return { isMissing: true };

    const isAllBuy = vals.filter(v => v !== null).every(v => v > 0);
    const isAllSell = vals.filter(v => v !== null).every(v => v < 0);

    const isShortBuy = (v1d > 0 && v3d > 0);
    const isShortSell = (v1d < 0 && v3d < 0);
    const isMidBuy = (v20d > 0 || v10d > 0);
    const isMidSell = (v20d < 0 || v10d < 0);

    const isTurnaroundToBuy = (v20d < 0 || v10d < 0) && (v1d > 0 && v3d > 0);
    const isTurnaroundToSell = (v20d > 0 || v10d > 0) && (v1d < 0 && v3d < 0);

    return {
        isMissing: false,
        isAllBuy,
        isAllSell,
        isShortBuy,
        isShortSell,
        isMidBuy,
        isMidSell,
        isTurnaroundToBuy,
        isTurnaroundToSell,
        v1d, v3d, v5d, v10d, v20d
    };
}

function interpretFlowStatus(flow) {
    if (!flow || flow.data_available === false) {
        return { shortTerm: "수급 부족", midTerm: "수급 부족", caseType: "CASE6", summary: "수급 데이터 부족으로 통합 판단을 보류합니다." };
    }

    const pa = flow.periods_analysis || {};
    const fEval = evalSubjectFlow(pa.foreign);
    const iEval = evalSubjectFlow(pa.institution);

    // CASE 6: 둘 다 수급 데이터 없음
    if (fEval.isMissing && iEval.isMissing) {
        return { shortTerm: "수급 부족", midTerm: "수급 부족", caseType: "CASE6", summary: "수급 데이터 부족으로 통합 판단을 보류합니다." };
    }

    // CASE 5: 한쪽 수급 데이터 없음
    if (fEval.isMissing && !iEval.isMissing) {
        const instDesc = (iEval.isAllBuy || (iEval.isShortBuy && iEval.isMidBuy)) ? "단·중기 매수 우위" : (iEval.isShortSell ? "단기 매도 우위" : "수급 혼조세");
        return { shortTerm: "외국인 미확인", midTerm: "기관 " + instDesc, caseType: "CASE5", summary: `외국인 수급 데이터는 확인되지 않으며 기관은 ${instDesc}입니다.` };
    }
    if (!fEval.isMissing && iEval.isMissing) {
        const frgnDesc = (fEval.isAllBuy || (fEval.isShortBuy && fEval.isMidBuy)) ? "단·중기 매수 우위" : (fEval.isShortSell ? "단기 매도 우위" : "수급 혼조세");
        return { shortTerm: "기관 미확인", midTerm: "외국인 " + frgnDesc, caseType: "CASE5", summary: `기관 수급 데이터는 확인되지 않으며 외국인은 ${frgnDesc}입니다.` };
    }

    // CASE 2: 외국인과 기관 모두 단·중기 순매수 우위
    if ((fEval.isAllBuy || (fEval.isShortBuy && fEval.isMidBuy)) && (iEval.isAllBuy || (iEval.isShortBuy && iEval.isMidBuy))) {
        return { shortTerm: "쌍끌이 매수", midTerm: "단·중기 매수 우위", caseType: "CASE2", summary: "외국인과 기관 모두 단·중기 순매수 우위입니다." };
    }

    // CASE 3: 중기 매도 우위에서 최근 단기 매수세로 전환 (20D-, 10D-, 5D+, 3D+, 1D+)
    if (fEval.isTurnaroundToBuy && iEval.isTurnaroundToBuy) {
        return { shortTerm: "단기 매수 전환", midTerm: "중기 매도 전환", caseType: "CASE3", summary: "중기 매도 우위에서 최근 단기 매수세로 전환되었으며 단기 쌍끌이 매수가 유입 중입니다." };
    } else if (fEval.isTurnaroundToBuy || iEval.isTurnaroundToBuy) {
        const subjName = fEval.isTurnaroundToBuy ? "외국인" : "기관";
        return { shortTerm: "단기 매수 전환", midTerm: "중기 매도 전환", caseType: "CASE3", summary: `중기 매도 우위에서 최근 ${subjName} 중심의 단기 매수세로 전환되었습니다.` };
    }

    // CASE 4: 중기 매수 흐름은 남아 있으나 최근 단기 매도세 강화 (20D+, 10D+, 5D-, 3D-, 1D-)
    if (fEval.isTurnaroundToSell || iEval.isTurnaroundToSell) {
        return { shortTerm: "단기 매도 강화", midTerm: "중기 매수 잔여", caseType: "CASE4", summary: "중기 매수 흐름은 남아 있으나 최근 단기 매도세가 강화되었습니다." };
    }

    // CASE 1: 기관 단·중기 매수 우위 vs 외국인 기간별 혼조/중기 매도 우위
    if (iEval.isMidBuy && (fEval.isMidSell || (!fEval.isAllBuy && fEval.v20d < 0))) {
        return { shortTerm: "기관 매수 / 외인 혼조", midTerm: "기관 우위 / 외인 매도", caseType: "CASE1", summary: "기관은 단·중기 매수 우위이나 외국인은 기간별 혼조이며 중기 매도 우위입니다." };
    }
    if (fEval.isMidBuy && (iEval.isMidSell || (!iEval.isAllBuy && iEval.v20d < 0))) {
        return { shortTerm: "외인 매수 / 기관 혼조", midTerm: "외인 우위 / 기관 매도", caseType: "CASE1", summary: "외국인은 단·중기 매수 우위이나 기관은 기간별 혼조이며 중기 매도 우위입니다." };
    }

    // 일반 수급 혼조 / 매도 수렴 Fallback
    if (fEval.isShortSell && iEval.isShortSell) {
        return { shortTerm: "쌍끌이 매도", midTerm: "단기 동반 이탈", caseType: "MIXED", summary: "외국인과 기관의 동반 단기 매도세로 수급 압박이 지속되고 있습니다." };
    }

    return { shortTerm: "수급 혼조", midTerm: "방향성 관망", caseType: "MIXED", summary: "외국인과 기관 수급 주체 간 방향성이 엇갈리며 단기 혼조세를 보이고 있습니다." };
}

function interpretMomentumStatus(tech) {
    if (!tech || tech.data_available === false) {
        return { status: "기술 지표 데이터 부족", summary: "", rsiVal: 50 };
    }

    const rsiVal = tech.rsi != null ? Number(tech.rsi) : 50;
    const rmiVal = tech.rmi != null ? Number(tech.rmi) : null;
    const mfiVal = tech.mfi != null ? Number(tech.mfi) : null;

    let summary = "";
    if (rsiVal >= 65 || (rmiVal !== null && rmiVal >= 65)) {
        summary = "RSI 지표 단기 과열 구간 진입";
    } else if (rsiVal <= 38 || (rmiVal !== null && rmiVal <= 38)) {
        summary = "RSI 과매도 구간 기술적 반등 기댓값 유효";
    } else if (rsiVal >= 50 && (rmiVal === null || rmiVal >= 50)) {
        summary = "상승 모멘텀 양호 유지";
    } else {
        summary = "기술적 모멘텀 약화";
    }

    return { status: summary, summary, rsiVal, rmiVal, mfiVal };
}

function interpretBollingerStatus(tech, timing) {
    if (!tech && !timing) return "볼린저 데이터 부족";

    const bb = timing ? timing.bollinger_bands : null;
    const pos = tech ? tech.bollinger_position : null;

    if (bb) {
        if (bb.signal === "BUY") return "볼린저 하단 반등 가능 구역";
        if (bb.signal === "SELL") return "볼린저 상단 저항 경계 구역";
    }
    if (pos) {
        if (pos.includes("상단")) return "볼린저 상단 접근";
        if (pos.includes("하단")) return "볼린저 하단 접근";
        if (pos.includes("중앙") || pos.includes("중간")) return "볼린저 중심선 안착";
    }

    return "볼린저 중심선 부근 안착";
}

function interpretTrendStatus(tech, dec) {
    if (!tech) return { trend: "추세 데이터 부족", isDowntrend: false, isUptrend: false };

    const price = tech.latest_close || 0;
    const ma60 = tech.sma_60 || tech.ma60 || 0;
    const ma120 = tech.sma_120 || 0;

    let trend = "이평선 추세 중립";
    let isDowntrend = false;
    let isUptrend = false;

    if (price > 0 && ma60 > 0 && ma120 > 0) {
        if (price > ma60 && ma60 > ma120) {
            trend = "MA60/120 정배열 상승 추세";
            isUptrend = true;
        } else if (price < ma60 && ma60 <= ma120 * 1.01) {
            trend = "MA60/120 역배열 하락 추세";
            isDowntrend = true;
        } else if (price < ma60 && ma60 > ma120) {
            trend = "중기 상승 추세 내 단기 조정";
        } else if (price > ma60 && ma60 < ma120) {
            trend = "하락 추세 속 단기 기술적 반등";
        }
    } else if (tech.is_aligned_bullish) {
        trend = "상승 정배열 추세";
        isUptrend = true;
    } else if (tech.is_aligned_bearish) {
        trend = "하락 역배열 추세";
        isDowntrend = true;
    }

    return { trend, isDowntrend, isUptrend };
}

function buildIntegratedOpinion(flow, tech, dec, timing) {
    if ((!flow || flow.data_available === false) && (!tech || tech.data_available === false)) {
        return "수급 및 기술 지표 데이터 부족으로 통합 판단을 보류합니다.";
    }

    const flowRes = interpretFlowStatus(flow);
    const momRes = interpretMomentumStatus(tech);
    const trendRes = interpretTrendStatus(tech, dec);

    if (flowRes.caseType === "CASE6") {
        return "수급 데이터 부족으로 통합 판단을 보류합니다.";
    }

    const flowSummary = flowRes.summary;

    let techAux = "";
    if (momRes.rsiVal >= 65) {
        techAux = " RSI 단기 과열에 따른 추격매수 부담이 존재합니다.";
    } else if (momRes.rsiVal <= 38) {
        techAux = " 과매도 구간 지지에 따른 기술적 반등 가능성이 존재합니다.";
    } else if (trendRes.isUptrend) {
        techAux = " 이평선 상승 정배열 추세가 양호하게 유지 중입니다.";
    } else if (trendRes.isDowntrend) {
        techAux = " 중기 이평선 역배열 하락 추세 구간입니다.";
    }

    return `${flowSummary}${techAux}`.trim();
}

// 🤖 AI 투자판단 종합 리포트 UI 렌더링 함수 (3차-N)
// 🤖 AI 투자판단 종합 리포트 UI 렌더링 함수 (TOP & MIDDLE 3단 압축 구조)
function renderComprehensiveReport(resData) {
    if (!resData || !resData.data) return;

    const data = resData.data;
    const flow = data.flow_analysis || {};
    const tech = data.technical_analysis || {};
    const dec = data.decision || {};
    const timing = data.timing_analysis || {};
    const cross = resData.cross_analysis || {};

    const flowRes = interpretFlowStatus(flow);
    const momRes = interpretMomentumStatus(tech);
    const bollStr = interpretBollingerStatus(tech, timing);
    const trendRes = interpretTrendStatus(tech, dec);
    const integratedOp = buildIntegratedOpinion(flow, tech, dec, timing);

    // ① 수급 판단 (외국인·기관)
    const flowTextEl = document.getElementById('compFlowText');
    if (flowTextEl) {
        const ffcs = flow.ffcs_score !== undefined && flow.ffcs_score !== null ? `${Number(flow.ffcs_score).toFixed(1)}점` : "데이터 없음";

        const format1DFlow = (val) => {
            if (val === null || val === undefined || isNaN(val)) {
                return "데이터 없음";
            }
            const eok = val / 100000000;
            if (eok > 0) return `+${eok.toFixed(2)}억`;
            if (eok < 0) return `${eok.toFixed(2)}억`;
            return `0.00억`;
        };

        const pData = flow.periods_analysis || {};
        const frgnRaw = (pData.foreign && pData.foreign['1d']) ? pData.foreign['1d'].net_buy : null;
        const instRaw = (pData.institution && pData.institution['1d']) ? pData.institution['1d'].net_buy : null;

        const frgn = format1DFlow(frgnRaw);
        const inst = format1DFlow(instRaw);

        flowTextEl.innerHTML = `• <strong>FFCS 수급점수:</strong> ${ffcs}<br>• <strong>단기/중기 수급:</strong> ${flowRes.summary}<br>• <strong>최근 1일 수급:</strong> 외인(${frgn}) / 기관(${inst})`;
    }

    // ② 기술적 상태 (RSI·RMI·이평선·볼린저)
    const techTextEl = document.getElementById('compTechText');
    if (techTextEl) {
        const rsi = tech.rsi != null ? Number(tech.rsi).toFixed(1) : "-";
        const rmi = tech.rmi != null ? Number(tech.rmi).toFixed(1) : "미확인";
        const mfi = tech.mfi != null ? Number(tech.mfi).toFixed(1) : "미확인";
        techTextEl.innerHTML = `• <strong>RSI / RMI / MFI:</strong> RSI(${rsi}) | RMI(${rmi}) | MFI(${mfi})<br>• <strong>기술 모멘텀:</strong> ${momRes.status}<br>• <strong>볼린저 / 추세:</strong> ${bollStr} | ${trendRes.trend}`;
    }

    // ③ 종합 해석 & 행동 방향
    const summaryTextEl = document.getElementById('compSummaryText');
    const conflictBadgeEl = document.getElementById('compConflictBadge');

    const isConflict = (cross && cross.status_label && cross.status_label.includes("충돌")) || (momRes && Array.isArray(momRes.conflicts) && momRes.conflicts.length > 0);
    if (conflictBadgeEl) {
        conflictBadgeEl.style.display = isConflict ? "inline-block" : "none";
    }

    if (summaryTextEl) {
        try {
            const statusLabel = cross.status_label || "🟢 지표 종합 분석 완료";
            const actionStr = dec.decision || "HOLD";
            const tfInfo = formatTrendFilterInfo(dec.trend_filter, dec.original_decision, dec.decision);

            // 1. 상단 핵심요약 (기본 노출 최대 3개: 📌 상태 / 🎯 행동 / 📝 종합)
            const topSummaryHtml = `
                <div style="font-size:12px; font-weight:700; color:#e2e8f0; margin-bottom:4px;">
                    📌 <strong>상태:</strong> <span style="color:${cross.status_color || '#38bdf8'}">${statusLabel}</span>
                </div>
                <div style="font-size:12px; color:#f8fafc; font-weight:700; margin-bottom:4px;">
                    🎯 <strong>행동:</strong> TODAY ACTION <strong>[${actionStr}]</strong> 유지 권장
                </div>
                <div style="font-size:11.5px; color:#cbd5e1; line-height:1.45; margin-bottom:6px;">
                    📝 <strong>종합:</strong> ${integratedOp}
                </div>
            `;

            // 2. 5대 보조지표 Compact Summary (세로 1행씩 key-value)
            const compactMetricsHtml = renderCompactMetricsHTML(tech, flow);

            // 3. 상세 토글 (기존 상세카드 100% 보존, Default 접힘)
            const originalStepCardsHtml = renderStepAnalysisSummaryHTML(tech, flow);
            const tfReasonHtml = tfInfo.reasonText ? `
                <div class="step-summary-block trend-block" style="margin-top:6px; padding:6px 10px; background:rgba(30,41,59,0.5); border:1px solid rgba(255,255,255,0.06); border-radius:6px; font-size:0.8rem; color:#cbd5e1;">
                    <span style="color:#a78bfa; font-weight:600;">[추세 진단]</span> ${tfInfo.badgeHtml} <span style="margin-left:4px;">${tfInfo.reasonText}</span>
                </div>
            ` : '';

            const toggleSectionHtml = `
                <button type="button" id="btnToggleSubMetrics" class="f7r4-toggle-btn" onclick="toggleSubMetricsDetail()">
                    <span>📊 세부 지표 및 근거 보기 ▾</span>
                </button>
                <div id="subMetricsDetailBox" style="display: none; margin-top: 6px;">
                    ${tfReasonHtml}
                    ${originalStepCardsHtml}
                </div>
            `;

            summaryTextEl.innerHTML = topSummaryHtml + compactMetricsHtml + toggleSectionHtml;

        } catch (e) {
            console.warn('[F7R4] renderComprehensiveReport compact fail-safe:', e);
            const statusLabel = cross.status_label || "🟢 지표 종합 분석 완료";
            const actionStr = dec.decision || "HOLD";
            summaryTextEl.innerHTML = `
                <div style="font-weight:700; color:#e2e8f0; margin-bottom:3px;">📌 <strong>상태:</strong> <span style="color:${cross.status_color || '#38bdf8'}">${statusLabel}</span></div>
                <div style="font-size:11.5px; color:#cbd5e1; margin-bottom:4px;">• <strong>통합 검토의견:</strong> ${integratedOp}</div>
                <div style="font-size:11.5px; color:#f8fafc; font-weight:700;">• <strong>행동 방향:</strong> TODAY ACTION <strong>[${actionStr}]</strong> 유지 권장</div>
                ${renderStepAnalysisSummaryHTML(tech, flow)}
            `;
        }
    }

    // 하단 주요 기술지표 뱃지 바 업데이트
    const bRsi = document.getElementById('badgeRsi');
    const bRmi = document.getElementById('badgeRmi');
    const bMfi = document.getElementById('badgeMfi');
    const bBoll = document.getElementById('badgeBoll');
    const bMa60 = document.getElementById('badgeMa60');
    const bMa120 = document.getElementById('badgeMa120');

    if (bRsi) bRsi.innerText = `RSI: ${tech.rsi != null ? Number(tech.rsi).toFixed(1) : '-'}`;
    if (bRmi) bRmi.innerText = `RMI: ${tech.rmi != null ? Number(tech.rmi).toFixed(1) : '미확인'}`;
    if (bMfi) bMfi.innerText = `MFI: ${tech.mfi != null ? Number(tech.mfi).toFixed(1) : '미확인'}`;
    if (bBoll) bBoll.innerText = `Bollinger: ${tech.bollinger_position || '중앙'}`;
    if (bMa60) bMa60.innerText = `MA60: ${tech.sma_60 ? tech.sma_60.toLocaleString() + '원' : (tech.ma60 ? tech.ma60.toLocaleString() + '원' : '-')}`;
    if (bMa120) bMa120.innerText = `MA120: ${tech.sma_120 ? tech.sma_120.toLocaleString() + '원' : '-'}`;
}

// STEP 1~3 신규 분석 데이터(추세, 거래강도, 수급근거) 표시용 HTML 헬퍼 함수
function renderStepAnalysisSummaryHTML(tech, flow) {
    let html = '';

    // 1. [추세]
    const trend = tech?.trend_analysis;
    if (trend && trend.available !== false) {
        const stateMap = {
            'STRONG_UP': '강한 상승',
            'UP': '상승',
            'NEUTRAL': '중립/전환',
            'DOWN': '하락',
            'STRONG_DOWN': '강한 하락'
        };
        const stateKo = stateMap[trend.trend_state] || trend.trend_state || '중립';
        const reasons = (trend.trend_reasons || []).slice(0, 2).join(', ');
        html += `
        <div class="step-summary-block trend-block" style="margin-top:8px; padding:6px 10px; background:rgba(30,41,59,0.5); border:1px solid rgba(255,255,255,0.06); border-radius:6px; font-size:0.82rem;">
            <span style="color:#60a5fa; font-weight:600;">[추세]</span> 
            <strong style="color:#f8fafc;">${stateKo}</strong> <span style="color:#cbd5e1;">(${trend.trend_score}점)</span> 
            ${reasons ? `<span style="color:#94a3b8; font-size:0.78rem;">- ${reasons}</span>` : ''}
        </div>`;
    } else if (trend && trend.available === false) {
        html += `<div class="step-summary-block trend-block" style="margin-top:8px; padding:6px 10px; background:rgba(30,41,59,0.3); border:1px solid rgba(255,255,255,0.04); border-radius:6px; font-size:0.8rem; color:#64748b;">[추세] 데이터 부족 (125일 필요)</div>`;
    }

    // 2. [거래 강도]
    const vol = tech?.volume_analysis;
    if (vol && vol.available !== false) {
        const stateMap = {
            'VERY_HIGH': '매우 높음',
            'HIGH': '높음',
            'NORMAL': '보통',
            'LOW': '낮음'
        };
        const stateKo = stateMap[vol.volume_state] || vol.volume_state || '보통';
        const tSourceTag = vol.turnover_source === 'ESTIMATED' ? '<span style="color:#f59e0b; font-size:0.75rem;">(추정대금)</span>' : '';
        html += `
        <div class="step-summary-block vol-block" style="margin-top:6px; padding:6px 10px; background:rgba(30,41,59,0.5); border:1px solid rgba(255,255,255,0.06); border-radius:6px; font-size:0.82rem;">
            <span style="color:#34d399; font-weight:600;">[거래 강도]</span> 
            <strong style="color:#f8fafc;">${stateKo}</strong> 
            <span style="color:#cbd5e1; font-size:0.78rem;">(거래량 ${vol.volume_ratio}배 / 거래대금 ${vol.turnover_ratio}배 ${tSourceTag})</span>
        </div>`;
    }

    // 3. [수급 근거]
    if (flow && flow.flow_state) {
        const stateMap = {
            'STRONG_IMPROVING': '강한 수급 개선',
            'IMPROVING': '수급 개선',
            'NEUTRAL': '수급 중립',
            'WEAKENING': '수급 약화',
            'STRONG_WEAKENING': '강한 수급 약화'
        };
        const stateKo = stateMap[flow.flow_state] || flow.flow_state || '수급 중립';
        const fReasons = (flow.flow_reasons || []).slice(0, 3);
        const fRisks = (flow.flow_risks || []).slice(0, 2);

        html += `
        <div class="step-summary-block flow-block" style="margin-top:6px; padding:6px 10px; background:rgba(30,41,59,0.5); border:1px solid rgba(255,255,255,0.06); border-radius:6px; font-size:0.82rem;">
            <div style="margin-bottom:2px;"><span style="color:#a78bfa; font-weight:600;">[수급 판단]</span> <strong style="color:#f8fafc;">${stateKo}</strong></div>
            ${fReasons.length > 0 ? `<div style="color:#cbd5e1; font-size:0.78rem;">✔ ${fReasons.join(' / ')}</div>` : ''}
            ${fRisks.length > 0 ? `<div style="color:#f87171; font-size:0.78rem; margin-top:2px;">⚠️ 리스크: ${fRisks.join(' / ')}</div>` : ''}
        </div>`;
    }

    // 4. [시장 대비 강도 (Relative Strength)]
    const rsData = tech?.relative_strength_analysis;
    if (rsData) {
        if (rsData.available === false) {
            const isEtfReason = (rsData.reason && rsData.reason.includes("ETF"));
            const emptyText = isEtfReason ? "ETF 벤치마크 미설정" : "데이터 부족";
            html += `
            <div class="step-summary-block rs-block" style="margin-top:6px; padding:6px 10px; background:rgba(30,41,59,0.3); border:1px solid rgba(255,255,255,0.04); border-radius:6px; font-size:0.8rem; color:#94a3b8;">
                <span style="color:#f59e0b; font-weight:600;">[시장 대비 강도]</span> ${emptyText}
            </div>`;
        } else if (rsData.available === true) {
            const rsStateMap = {
                'STRONG': '20일 시장 대비 매우 강한 상대강세',
                'OUTPERFORM': '20일 시장 대비 상대적 강세',
                'NEUTRAL': '20일 시장 대비 중립',
                'UNDERPERFORM': '20일 시장 대비 상대적 약세',
                'WEAK': '20일 시장 대비 매우 약한 상대약세'
            };
            const rsStateKo = rsStateMap[rsData.rs_state] || rsData.rs_state || '20일 시장 대비 중립';
            const isRelDefenseInDrop = (
                (rsData.rs_state === 'STRONG' || rsData.rs_state === 'OUTPERFORM')
                && rsData.stock_return_20d !== null && rsData.stock_return_20d !== undefined
                && Number(rsData.stock_return_20d) < 0
            );
            const relDropNote = isRelDefenseInDrop
                ? `<span style="color:#fbbf24; font-size:0.74rem; margin-left:4px;">(하락장 상대 방어 · 절대 상승 아님)</span>`
                : '';

            let stateColor = '#cbd5e1';
            if (rsData.rs_state === 'STRONG' || rsData.rs_state === 'OUTPERFORM') {
                stateColor = '#f87171';
            } else if (rsData.rs_state === 'WEAK' || rsData.rs_state === 'UNDERPERFORM') {
                stateColor = '#60a5fa';
            }

            const rs20Str = (rsData.rs_20d >= 0 ? `+${rsData.rs_20d}` : `${rsData.rs_20d}`);
            const bmName = rsData.benchmark || 'KOSPI';

            let subRsParts = [];
            if (rsData.rs_5d !== null && rsData.rs_5d !== undefined) {
                subRsParts.push(`5일 ${rsData.rs_5d >= 0 ? '+' : ''}${rsData.rs_5d}%p`);
            }
            if (rsData.rs_60d !== null && rsData.rs_60d !== undefined) {
                subRsParts.push(`60일 ${rsData.rs_60d >= 0 ? '+' : ''}${rsData.rs_60d}%p`);
            }
            const subRsText = subRsParts.length > 0 ? ` (${subRsParts.join(' / ')})` : '';
            const rsReasons = (rsData.rs_reasons || []).slice(0, 2).join(' • ');

            html += `
            <div class="step-summary-block rs-block" style="margin-top:6px; padding:6px 10px; background:rgba(30,41,59,0.5); border:1px solid rgba(255,255,255,0.06); border-radius:6px; font-size:0.82rem;">
                <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:4px; margin-bottom:2px;">
                    <div>
                        <span style="color:#f59e0b; font-weight:600;">[시장 대비 상대강도]</span> 
                        <strong style="color:${stateColor}; margin-left:4px;">${rsStateKo}</strong>${relDropNote}
                        <span style="color:#e2e8f0; font-weight:600; margin-left:6px;">20일 ${rs20Str}%p</span> 
                        <span style="color:#94a3b8; font-size:0.78rem;">/ ${bmName}</span>
                    </div>
                    ${subRsText ? `<span style="color:#94a3b8; font-size:0.75rem;">${subRsText}</span>` : ''}
                </div>
                ${rsReasons ? `<div style="color:#cbd5e1; font-size:0.78rem;">✔ ${rsReasons}</div>` : ''}
            </div>`;
        }
    }

    // 5. [가격 리스크 (Risk Analysis)]
    const rData = tech?.risk_analysis;
    if (rData) {
        if (rData.available === false) {
            html += `
            <div class="step-summary-block risk-block" style="margin-top:6px; padding:6px 10px; background:rgba(30,41,59,0.3); border:1px solid rgba(255,255,255,0.04); border-radius:6px; font-size:0.8rem; color:#94a3b8;">
                <span style="color:#f87171; font-weight:600;">[가격 리스크]</span> 데이터 부족
            </div>`;
        } else if (rData.available === true) {
            const riskStateMap = {
                'LOW': '낮음',
                'NORMAL': '보통',
                'HIGH': '높음',
                'VERY_HIGH': '매우 높음'
            };

            const hasAtr = (rData.atr_pct !== null && rData.atr_pct !== undefined && rData.risk_state !== null);
            const riskStateKo = hasAtr ? (riskStateMap[rData.risk_state] || '보통') : null;

            let stateColor = '#cbd5e1';
            if (hasAtr && (rData.risk_state === 'HIGH' || rData.risk_state === 'VERY_HIGH')) {
                stateColor = '#fbbf24';
            }

            const pDays = rData.period_high_days || 180;
            const ddStr = rData.drawdown_from_high_pct !== null && rData.drawdown_from_high_pct !== undefined 
                ? `${rData.drawdown_from_high_pct >= 0 ? '+' : ''}${rData.drawdown_from_high_pct}%` 
                : '-';
            const ddText = `${pDays}일 고점 대비 ${ddStr}`;

            const rReasons = (rData.risk_reasons || []).slice(0, 2).join(' • ');

            let summaryHeader = '';
            if (hasAtr) {
                summaryHeader = `
                    <span style="color:#f87171; font-weight:600;">[가격 리스크]</span> 
                    <span style="color:#cbd5e1; margin-left:4px;">변동성 <strong style="color:${stateColor};">${riskStateKo}</strong></span>
                    <span style="color:#e2e8f0; font-weight:600; margin-left:6px;">ATR ${rData.atr_pct}%</span>
                    <span style="color:#94a3b8; font-size:0.78rem; margin-left:6px;">| ${ddText}</span>
                `;
            } else {
                summaryHeader = `
                    <span style="color:#f87171; font-weight:600;">[가격 리스크]</span> 
                    <span style="color:#94a3b8; margin-left:4px; font-size:0.8rem;">변동성: 데이터 부족</span>
                    <span style="color:#94a3b8; font-size:0.78rem; margin-left:6px;">| ${ddText}</span>
                `;
            }

            html += `
            <div class="step-summary-block risk-block" style="margin-top:6px; padding:6px 10px; background:rgba(30,41,59,0.5); border:1px solid rgba(255,255,255,0.06); border-radius:6px; font-size:0.82rem;">
                <div style="margin-bottom:2px;">
                    ${summaryHeader}
                </div>
                ${rReasons ? `<div style="color:#cbd5e1; font-size:0.78rem;">✔ ${rReasons}</div>` : ''}
            </div>`;
        }
    }

    return html;
}

// ==================================================
// F7R4: 세부 지표 및 근거 토글 핸들러
// ==================================================
window.toggleSubMetricsDetail = function() {
    const el = document.getElementById('subMetricsDetailBox');
    const btn = document.getElementById('btnToggleSubMetrics');
    if (!el || !btn) return;
    const isHidden = el.style.display === 'none';
    el.style.display = isHidden ? 'block' : 'none';
    btn.innerHTML = isHidden 
        ? '<span>📊 세부 지표 및 근거 접기 ▴</span>' 
        : '<span>📊 세부 지표 및 근거 보기 ▾</span>';
};

// ==================================================
// F7R4: 5대 보조지표 Compact Summary (세로 1행씩 key-value)
// ==================================================
function renderCompactMetricsHTML(tech, flow) {
    try {
        // 1. [추세]
        const trend = tech?.trend_analysis;
        let trendKo = '중립';
        let trendColor = '#cbd5e1';
        if (trend && trend.available !== false) {
            const stateMap = {
                'STRONG_UP': '강한 상승',
                'UP': '상승',
                'NEUTRAL': '중립/전환',
                'DOWN': '하락',
                'STRONG_DOWN': '강한 하락'
            };
            trendKo = stateMap[trend.trend_state] || trend.trend_state || '중립';
            if (trend.trend_state === 'STRONG_UP' || trend.trend_state === 'UP') trendColor = '#f87171';
            else if (trend.trend_state === 'STRONG_DOWN' || trend.trend_state === 'DOWN') trendColor = '#60a5fa';
        } else if (trend && trend.available === false) {
            trendKo = '데이터 부족';
            trendColor = '#94a3b8';
        }

        // 2. [거래 강도]
        const vol = tech?.volume_analysis;
        let volKo = '보통';
        let volColor = '#cbd5e1';
        if (vol && vol.available !== false) {
            const stateMap = {
                'VERY_HIGH': '매우 높음',
                'HIGH': '높음',
                'NORMAL': '보통',
                'LOW': '낮음'
            };
            volKo = stateMap[vol.volume_state] || vol.volume_state || '보통';
            if (vol.volume_state === 'VERY_HIGH' || vol.volume_state === 'HIGH') volColor = '#34d399';
            else if (vol.volume_state === 'LOW') volColor = '#94a3b8';
        } else if (vol && vol.available === false) {
            volKo = '데이터 부족';
            volColor = '#94a3b8';
        }

        // 3. [수급]
        let flowKo = '수급 중립';
        let flowColor = '#cbd5e1';
        if (flow && flow.flow_state) {
            const stateMap = {
                'STRONG_IMPROVING': '강한 수급 개선',
                'IMPROVING': '수급 개선',
                'NEUTRAL': '수급 중립',
                'WEAKENING': '수급 약화',
                'STRONG_WEAKENING': '강한 수급 약화'
            };
            flowKo = stateMap[flow.flow_state] || flow.flow_state || '수급 중립';
            if (flow.flow_state === 'STRONG_IMPROVING' || flow.flow_state === 'IMPROVING') flowColor = '#c4b5fd';
            else if (flow.flow_state === 'STRONG_WEAKENING' || flow.flow_state === 'WEAKENING') flowColor = '#f87171';
        } else {
            flowKo = '데이터 부족';
            flowColor = '#94a3b8';
        }

        // 4. [시장 대비]
        const rsData = tech?.relative_strength_analysis;
        let rsKo = '중립';
        let rsColor = '#cbd5e1';
        if (rsData) {
            if (rsData.available === false) {
                const isEtfReason = (rsData.reason && rsData.reason.includes("ETF"));
                rsKo = isEtfReason ? "ETF 미설정" : "데이터 부족";
                rsColor = '#94a3b8';
            } else if (rsData.available === true) {
                const rsStateMap = {
                    'STRONG': '20일 상대적 매우 강세',
                    'OUTPERFORM': '20일 상대적 강세',
                    'NEUTRAL': '20일 시장 중립',
                    'UNDERPERFORM': '20일 상대적 약세',
                    'WEAK': '20일 상대적 매우 약세'
                };
                rsKo = rsStateMap[rsData.rs_state] || rsData.rs_state || '20일 시장 중립';
                if (
                    (rsData.rs_state === 'STRONG' || rsData.rs_state === 'OUTPERFORM')
                    && rsData.stock_return_20d !== null && rsData.stock_return_20d !== undefined
                    && Number(rsData.stock_return_20d) < 0
                ) {
                    rsKo += '(하락장 방어)';
                }
                if (rsData.rs_state === 'STRONG' || rsData.rs_state === 'OUTPERFORM') rsColor = '#f87171';
                else if (rsData.rs_state === 'WEAK' || rsData.rs_state === 'UNDERPERFORM') rsColor = '#60a5fa';
            }
        } else {
            rsKo = '데이터 부족';
            rsColor = '#94a3b8';
        }

        // 5. [가격 리스크]
        const rData = tech?.risk_analysis;
        let riskKo = '변동성 보통';
        let riskColor = '#cbd5e1';
        if (rData) {
            if (rData.available === false) {
                riskKo = '데이터 부족';
                riskColor = '#94a3b8';
            } else if (rData.available === true) {
                const riskStateMap = {
                    'LOW': '낮음',
                    'NORMAL': '보통',
                    'HIGH': '높음',
                    'VERY_HIGH': '매우 높음'
                };
                const hasAtr = (rData.atr_pct !== null && rData.atr_pct !== undefined && rData.risk_state !== null);
                if (hasAtr) {
                    const rState = riskStateMap[rData.risk_state] || '보통';
                    riskKo = `변동성 ${rState}`;
                    if (rData.risk_state === 'HIGH' || rData.risk_state === 'VERY_HIGH') riskColor = '#fbbf24';
                    else if (rData.risk_state === 'LOW') riskColor = '#34d399';
                } else {
                    riskKo = '변동성 데이터 부족';
                    riskColor = '#94a3b8';
                }
            }
        } else {
            riskKo = '데이터 부족';
            riskColor = '#94a3b8';
        }

        return `
            <div class="f7r4-compact-metrics">
                <div class="f7r4-metric-row">
                    <span class="f7r4-metric-lbl">추세</span>
                    <strong style="color: ${trendColor};">${trendKo}</strong>
                </div>
                <div class="f7r4-metric-row">
                    <span class="f7r4-metric-lbl">거래강도</span>
                    <strong style="color: ${volColor};">${volKo}</strong>
                </div>
                <div class="f7r4-metric-row">
                    <span class="f7r4-metric-lbl">수급</span>
                    <strong style="color: ${flowColor};">${flowKo}</strong>
                </div>
                <div class="f7r4-metric-row">
                    <span class="f7r4-metric-lbl">시장대비</span>
                    <strong style="color: ${rsColor};">${rsKo}</strong>
                </div>
                <div class="f7r4-metric-row" style="border-bottom: none;">
                    <span class="f7r4-metric-lbl">가격리스크</span>
                    <strong style="color: ${riskColor};">${riskKo}</strong>
                </div>
            </div>
        `;
    } catch (e) {
        console.warn('[F7R4] renderCompactMetricsHTML error:', e);
        return '';
    }
}

// 🔮 종합 수급·기술 지표 비교 분석 (Cross Analysis) UI 렌더링 함수
function renderCrossAnalysis(crossData) {
    const badgeEl = document.getElementById('crossStatusBadge');
    const fcsValEl = document.getElementById('crossFcsVal');
    const fcsDirEl = document.getElementById('crossFcsDir');
    const rsiValEl = document.getElementById('crossRsiVal');
    const rsiDirEl = document.getElementById('crossRsiDir');
    const rmiValEl = document.getElementById('crossRmiVal');
    const rmiDirEl = document.getElementById('crossRmiDir');
    const smartValEl = document.getElementById('crossSmartVal');
    const smartDirEl = document.getElementById('crossSmartDir');
    const reasonListEl = document.getElementById('crossReasonList');

    if (!crossData || !crossData.available) {
        if (badgeEl) {
            badgeEl.innerText = "데이터 부족 / 판단 보류";
            badgeEl.style.background = "rgba(148, 163, 184, 0.2)";
            badgeEl.style.color = "#94a3b8";
            badgeEl.style.borderColor = "rgba(148, 163, 184, 0.3)";
        }
        if (reasonListEl) {
            reasonListEl.innerHTML = `<li>종합 수급 및 기술 지표 수집 대기 중 (판단 보류)</li>`;
        }
        return;
    }

    const label = crossData.status_label || "🟡 지표 중립 / 혼조";
    const color = crossData.status_color || "#eab308";
    const ind = crossData.indicators || {};

    if (badgeEl) {
        badgeEl.innerText = label;
        badgeEl.style.color = color;
        badgeEl.style.borderColor = color;
        badgeEl.style.background = `${color}22`;
    }

    // 4대 지표 값 및 방향 표시
    if (ind.ffcs) {
        if (fcsValEl) fcsValEl.innerText = `${ind.ffcs.val.toFixed(1)} 점`;
        if (fcsDirEl) fcsDirEl.innerText = ind.ffcs.label;
    }
    if (ind.rsi) {
        if (rsiValEl) rsiValEl.innerText = ind.rsi.val.toFixed(1);
        if (rsiDirEl) rsiDirEl.innerText = ind.rsi.label;
    }
    if (ind.rmi) {
        if (rmiValEl) rmiValEl.innerText = ind.rmi.val != null ? Number(ind.rmi.val).toFixed(1) : "미확인";
        if (rmiDirEl) rmiDirEl.innerText = ind.rmi.val != null ? ind.rmi.label : "➡️ 미확인";
    }

    if (reasonListEl) {
        const reasons = crossData.reasons || ["지표 간 수급/차트 비교 연산 완료"];
        reasonListEl.innerHTML = reasons.map(r => `<li>📌 ${r}</li>`).join('');
    }
}

// 🏛️ 세부 수급 (유효 데이터 주체만 동적 노출, null 주체 display: none)
function selectBreakdownPeriod(periodKey) {
    const periods = ['5d', '10d', '20d'];
    periods.forEach(p => {
        const btn = document.getElementById(`bdPBtn${p}`);
        if (btn) {
            if (p === periodKey) {
                btn.style.background = '#a855f7';
                btn.style.color = '#ffffff';
            } else {
                btn.style.background = 'transparent';
                btn.style.color = '#94a3b8';
            }
        }
    });

    const subjectsMap = [
        { key: 'foreign', cardId: 'cardForeign', valId: 'bdForeignNetBuy' },
        { key: 'individual', cardId: 'cardIndividual', valId: 'bdIndividualNetBuy' },
        { key: 'pension', cardId: 'cardPension', valId: 'bdPensionNetBuy' },
        { key: 'financial_investment', cardId: 'cardFinInv', valId: 'bdFinInvNetBuy' },
        { key: 'investment_trust', cardId: 'cardInvTrust', valId: 'bdInvTrustNetBuy' },
        { key: 'private_fund', cardId: 'cardPrivateFund', valId: 'bdPrivateFundNetBuy' }
    ];

    if (!currentInvestorBreakdownData || !currentInvestorBreakdownData.available) {
        subjectsMap.forEach(item => {
            const cardEl = document.getElementById(item.cardId);
            if (cardEl && item.key !== 'foreign' && item.key !== 'individual') {
                cardEl.style.display = 'none';
            }
        });
        return;
    }

    const cumData = (currentInvestorBreakdownData.cumulative && currentInvestorBreakdownData.cumulative[periodKey]) ? currentInvestorBreakdownData.cumulative[periodKey] : {};

    subjectsMap.forEach(item => {
        const cardEl = document.getElementById(item.cardId);
        const valEl = document.getElementById(item.valId);
        const val = cumData[item.key];

        // 값이 null 이거나 undefined인 경우 카드 자체를 화면에서 숨김 (더 이상 '- (미제공)' 노출 안함)
        if (val === null || val === undefined) {
            if (cardEl) cardEl.style.display = 'none';
        } else {
            if (cardEl) cardEl.style.display = 'block';
            if (valEl) {
                if (val > 0) valEl.innerHTML = `<span style="color: #ef4444;">+${val.toFixed(2)} 억원</span>`;
                else if (val < 0) valEl.innerHTML = `<span style="color: #3b82f6;">${val.toFixed(2)} 억원</span>`;
                else valEl.innerHTML = `<span style="color: #94a3b8;">0.00 억원</span>`;
            }
        }
    });
}

// 📊 수급 상세분석 기간 탭 선택 함수
function selectFlowPeriod(periodKey) {
    const periods = ['1d', '3d', '5d', '10d', '20d'];
    periods.forEach(p => {
        const btn = document.getElementById(`flowPBtn${p}`);
        if (btn) {
            if (p === periodKey) {
                btn.style.background = '#38bdf8';
                btn.style.color = '#0f172a';
            } else {
                btn.style.background = 'transparent';
                btn.style.color = '#94a3b8';
            }
        }
    });

    if (!currentDetailFlowData) return;
    const pData = currentDetailFlowData.periods_analysis || {};

    const frgnRaw = (pData.foreign && pData.foreign[periodKey]) ? pData.foreign[periodKey].net_buy : null;
    const instRaw = (pData.institution && pData.institution[periodKey]) ? pData.institution[periodKey].net_buy : null;

    const formatValStr = (rawVal) => {
        if (rawVal === null || rawVal === undefined || isNaN(rawVal)) {
            return `<span style="color: #94a3b8;">- (데이터 없음)</span>`;
        }
        const val = rawVal / 100000000;
        if (val > 0) return `<span style="color: #ef4444;">+${val.toFixed(2)} 억원 (순매수)</span>`;
        if (val < 0) return `<span style="color: #3b82f6;">${val.toFixed(2)} 억원 (순매도)</span>`;
        return `<span style="color: #94a3b8;">0.00 억원 (보합)</span>`;
    };

    const frgnElem = document.getElementById('detailForeignNetBuy');
    const instElem = document.getElementById('detailInstNetBuy');
    const concElem = document.getElementById('detailConcurrencyState');

    if (frgnElem) frgnElem.innerHTML = formatValStr(frgnRaw);
    if (instElem) instElem.innerHTML = formatValStr(instRaw);

    if (concElem) {
        if (frgnRaw === null || instRaw === null || frgnRaw === undefined || instRaw === undefined) {
            concElem.innerHTML = `<span style="color: #94a3b8;">- (데이터 부족)</span>`;
        } else if (frgnRaw > 0 && instRaw > 0) {
            concElem.innerHTML = `<span style="color: #ef4444;">🔥 외인+기관 쌍끌이 매수</span>`;
        } else if (frgnRaw < 0 && instRaw < 0) {
            concElem.innerHTML = `<span style="color: #3b82f6;">❄️ 외인+기관 쌍끌이 매도</span>`;
        } else if (frgnRaw > 0 && instRaw < 0) {
            concElem.innerHTML = `<span style="color: #38bdf8;">🌐 외국인 주도 매수</span>`;
        } else if (frgnRaw < 0 && instRaw > 0) {
            concElem.innerHTML = `<span style="color: #f59e0b;">🛡️ 기관 방어 매수</span>`;
        } else {
            concElem.innerHTML = `<span style="color: #94a3b8;">⚖️ 수급 관망 / 보합</span>`;
        }
    }
}

function renderDetailChart(flow, tech) {
    if (typeof Chart === 'undefined') {
        console.warn('[Chart] Chart.js가 아직 로드되지 않아 상세 차트 렌더링을 건너뜁니다.');
        return;
    }
    const canvas = document.getElementById('stockDetailChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    if (detailChartInstance) {
        detailChartInstance.destroy();
    }

    const periods = ["1d", "3d", "5d", "10d", "20d"];
    const pData = flow ? (flow.periods_analysis || {}) : {};

    const foreignFlows = periods.map(p => {
        const raw = (pData.foreign && pData.foreign[p]) ? pData.foreign[p].net_buy : null;
        return (raw !== null && raw !== undefined && !isNaN(raw)) ? raw / 100000000 : null;
    });
    const instFlows = periods.map(p => {
        const raw = (pData.institution && pData.institution[p]) ? pData.institution[p].net_buy : null;
        return (raw !== null && raw !== undefined && !isNaN(raw)) ? raw / 100000000 : null;
    });

    detailChartInstance = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: ["1일", "3일", "5일", "10일", "20일"],
            datasets: [
                {
                    label: '외국인 순매수 (억원)',
                    data: foreignFlows,
                    backgroundColor: 'rgba(56, 189, 248, 0.7)',
                    borderColor: '#38bdf8',
                    borderWidth: 1.5,
                    borderRadius: 4
                },
                {
                    label: '기관 순매수 (억원)',
                    data: instFlows,
                    backgroundColor: 'rgba(168, 85, 247, 0.7)',
                    borderColor: '#a855f7',
                    borderWidth: 1.5,
                    borderRadius: 4
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    position: 'top',
                    labels: { color: '#cbd5e1', font: { size: 11, weight: '700' } }
                },
                title: {
                    display: true,
                    text: '기간별 외국인 vs 기관 누적 순매수 동향 (억원)',
                    color: '#38bdf8',
                    font: { size: 12, weight: '700' }
                },
                tooltip: {
                    callbacks: {
                        label: function(context) {
                            const val = context.raw;
                            if (val === null || val === undefined) return `${context.dataset.label}: 데이터 없음`;
                            const sign = val > 0 ? '+' : '';
                            return `${context.dataset.label}: ${sign}${val.toFixed(2)} 억원`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    ticks: { color: '#94a3b8', font: { size: 11, weight: '700' } },
                    grid: { color: 'rgba(255,255,255,0.05)' }
                },
                y: {
                    ticks: {
                        color: '#94a3b8',
                        font: { size: 10 },
                        callback: function(value) { return value + '억'; }
                    },
                    grid: { color: 'rgba(255,255,255,0.05)' }
                }
            }
        }
    });
}

function closeDetailModal() {
    document.getElementById('detailModal').style.display = 'none';
}

let stockSearchDebounceTimer = null;

// 5. 종목 추가
function openAddStockModal() {
    hideTickerSuggestions();

    // 현재 포트폴리오 탭이 ETF인 경우 종목추가 모달의 자산 분류를 자동으로 ETF로 세팅
    if (typeof currentAssetType !== 'undefined' && currentAssetType === 'ETF') {
        const etfRadio = document.querySelector('input[name="addAssetType"][value="ETF"]');
        if (etfRadio) etfRadio.checked = true;
        const marketEl = document.getElementById('addMarketInput');
        if (marketEl) marketEl.value = 'ETF';
        const sectorEl = document.getElementById('addSectorInput');
        if (sectorEl) sectorEl.value = '기타';
    } else {
        const stockRadio = document.querySelector('input[name="addAssetType"][value="STOCK"]');
        if (stockRadio) stockRadio.checked = true;
        const marketEl = document.getElementById('addMarketInput');
        if (marketEl && marketEl.value === 'ETF') marketEl.value = 'KOSPI';
    }

    document.getElementById('addStockModal').style.display = 'flex';
}

function closeAddStockModal() {
    hideTickerSuggestions();
    document.getElementById('addStockModal').style.display = 'none';
}

function initAddStockFormEvents() {
    // 1. 자산 분류 (STOCK / ETF) 라디오 버튼 체인지 이벤트
    const radioBtns = document.querySelectorAll('input[name="addAssetType"]');
    radioBtns.forEach(radio => {
        radio.addEventListener('change', (e) => {
            const assetType = e.target.value;
            const marketEl = document.getElementById('addMarketInput');
            const sectorEl = document.getElementById('addSectorInput');

            if (assetType === 'ETF') {
                if (marketEl) marketEl.value = 'ETF';
                if (sectorEl) sectorEl.value = '기타';
            } else {
                if (marketEl && marketEl.value === 'ETF') marketEl.value = 'KOSPI';
            }

            const inputVal = document.getElementById('addTickerInput')?.value;
            if (inputVal && inputVal.trim()) {
                fetchTickerSuggestions(inputVal.trim());
            }
        });
    });

    // 2. 종목명/종목코드 실시간 입력 자동완성 이벤트
    const tickerInput = document.getElementById('addTickerInput');
    if (tickerInput) {
        tickerInput.addEventListener('input', (e) => {
            const query = e.target.value.trim();
            if (stockSearchDebounceTimer) clearTimeout(stockSearchDebounceTimer);

            if (!query) {
                hideTickerSuggestions();
                return;
            }

            stockSearchDebounceTimer = setTimeout(() => {
                fetchTickerSuggestions(query);
            }, 200);
        });

        tickerInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                hideTickerSuggestions();
            }
        });
    }

    // 3. 외부 클릭 시 연관 종목 드롭다운 닫기
    document.addEventListener('click', (e) => {
        const suggestionsBox = document.getElementById('addTickerSuggestions');
        const tickerInput = document.getElementById('addTickerInput');
        if (suggestionsBox && tickerInput) {
            if (!suggestionsBox.contains(e.target) && e.target !== tickerInput) {
                hideTickerSuggestions();
            }
        }
    });
}

const tickerSuggestionsCache = {};

// 실시간 연관 종목/ETF 검색 호출 (프론트엔드 캐싱 탑재)
async function fetchTickerSuggestions(query) {
    const suggestionsBox = document.getElementById('addTickerSuggestions');
    if (!suggestionsBox) return;

    const assetTypeRadio = document.querySelector('input[name="addAssetType"]:checked');
    const assetType = assetTypeRadio ? assetTypeRadio.value : 'ALL';
    const cacheKey = `${query.toLowerCase()}_${assetType}`;

    if (tickerSuggestionsCache[cacheKey]) {
        renderTickerSuggestions(tickerSuggestionsCache[cacheKey]);
        return;
    }

    try {
        const resp = await fetch(`/api/stock/search?query=${encodeURIComponent(query)}&asset_type=${assetType}`);
        if (!resp.ok) return;

        const data = await resp.json();
        const candidates = data.candidates || [];
        tickerSuggestionsCache[cacheKey] = candidates;
        renderTickerSuggestions(candidates);
    } catch (e) {
        console.error('Failed to fetch ticker suggestions:', e);
    }
}

function renderTickerSuggestions(candidates) {
    const suggestionsBox = document.getElementById('addTickerSuggestions');
    if (!suggestionsBox) return;

    if (candidates.length === 0) {
        suggestionsBox.innerHTML = `<div style="padding: 12px; font-size: 12px; color: #94a3b8; text-align: center;">일치하는 연관 종목/ETF가 없습니다.</div>`;
        suggestionsBox.style.display = 'block';
        return;
    }

    let html = '';
    candidates.forEach(c => {
        const isEtf = c.asset_type === 'ETF';
        const badgeClass = isEtf ? 'suggestion-badge etf' : 'suggestion-badge stock';
        const badgeLabel = isEtf ? `🧺 ETF (${c.manager || '운용사'})` : `📈 ${c.market || 'KOSPI'}`;
        const subLabel = isEtf ? `코드: ${c.ticker} | 운용사: ${c.manager || 'ETF'}` : `코드: ${c.ticker} | 시장: ${c.market}`;

        html += `
            <div class="suggestion-item" onclick="selectTickerSuggestion('${c.name}', '${c.ticker}', '${c.asset_type}', '${c.market}')">
                <div class="suggestion-info">
                    <span class="suggestion-name">${c.name} (${c.ticker})</span>
                    <span class="suggestion-sub">${subLabel}</span>
                </div>
                <span class="${badgeClass}">${badgeLabel}</span>
            </div>
        `;
    });

    suggestionsBox.innerHTML = html;
    suggestionsBox.style.display = 'block';
}

// 연관 종목 드롭다운 항목 클릭 처리
function selectTickerSuggestion(name, ticker, assetType, market) {
    const tickerInput = document.getElementById('addTickerInput');
    if (tickerInput) {
        tickerInput.value = `${name}(${ticker})`;
    }

    // 자산 분류 라디오 버튼 자동 동기화
    const targetType = assetType === 'ETF' ? 'ETF' : 'STOCK';
    const radioBtn = document.querySelector(`input[name="addAssetType"][value="${targetType}"]`);
    if (radioBtn) {
        radioBtn.checked = true;
    }

    // 시장 구분 자동 동기화
    const marketEl = document.getElementById('addMarketInput');
    if (marketEl) {
        if (targetType === 'ETF') {
            marketEl.value = 'ETF';
        } else if (market && (market === 'KOSPI' || market === 'KOSDAQ')) {
            marketEl.value = market;
        }
    }

    hideTickerSuggestions();
}

function hideTickerSuggestions() {
    const suggestionsBox = document.getElementById('addTickerSuggestions');
    if (suggestionsBox) {
        suggestionsBox.style.display = 'none';
        suggestionsBox.innerHTML = '';
    }
}

async function handleAddStock(event) {
    event.preventDefault();
    hideTickerSuggestions();

    const submitBtn = event.target.querySelector('button[type="submit"]');
    const origBtnText = submitBtn ? submitBtn.innerText : '포트폴리오에 저장';
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerText = '💾 저장 중...';
    }

    const assetTypeRadio = document.querySelector('input[name="addAssetType"]:checked');
    const assetType = assetTypeRadio ? assetTypeRadio.value : 'STOCK';

    const marketEl = document.getElementById('addMarketInput');
    const market = marketEl ? marketEl.value : (assetType === 'ETF' ? 'ETF' : 'KOSPI');

    const query = document.getElementById('addTickerInput').value;
    const price = parseFloat(document.getElementById('addPriceInput').value);
    const qty = parseInt(document.getElementById('addQtyInput').value);
    const buyDate = document.getElementById('addDateInput').value;
    const purpose = document.getElementById('addPurposeInput').value;
    const sectorEl = document.getElementById('addSectorInput');
    const sector = sectorEl ? sectorEl.value : (assetType === 'ETF' ? 'ETF' : '기타');

    try {
        const resp = await fetch('/api/portfolio', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ticker_or_name: query,
                avg_price: price,
                quantity: qty,
                buy_date: buyDate,
                investment_purpose: purpose,
                sector: sector,
                asset_type: assetType,
                market: market
            })
        });

        const data = await resp.json();
        if (resp.ok && data.status === "success") {
            alert(data.message);
            closeAddStockModal();
            fetchPortfolioData();
        } else {
            alert(`오류: ${data.detail || '종목 추가에 실패했습니다.'}`);
        }
    } catch (e) {
        alert(`통신 오류: ${e.message}`);
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerText = origBtnText;
        }
    }
}



// 6. 종목 삭제
async function handleDeleteStock(itemId, name) {
    if (!confirm(`'${name}' 종목을 포트폴리오에서 삭제하시겠습니까?`)) return;

    try {
        const resp = await fetch(`/api/portfolio/${itemId}`, { method: 'DELETE' });
        const data = await resp.json();
        if (resp.ok && data.status === "success") {
            fetchPortfolioData();
        } else {
            alert("삭제에 실패했습니다.");
        }
    } catch (e) {
        alert(`통신 오류: ${e.message}`);
    }
}

// 7. 물타기 시뮬레이션
function openSimModal() {
    document.getElementById('simModal').style.display = 'flex';
}
const openSimulateModal = openSimModal;

function closeSimModal() {
    document.getElementById('simModal').style.display = 'none';
}

function updateSimSelectOptions(items) {
    const sel = document.getElementById('simStockSelect');
    sel.innerHTML = '';
    items.forEach(item => {
        sel.innerHTML += `<option value="${item.id}">${item.name} (${item.ticker}) - 현재 평단 ${item.avg_price.toLocaleString()}원</option>`;
    });
}

function onSimStockChange() {
    document.getElementById('simResultBox').style.display = 'none';
}

async function handleSimulateAddBuy(event) {
    event.preventDefault();
    const itemId = parseInt(document.getElementById('simStockSelect').value);
    const addPrice = parseFloat(document.getElementById('simPriceInput').value);
    const addQty = parseInt(document.getElementById('simQtyInput').value);

    try {
        const resp = await fetch('/api/portfolio/simulate-add-buy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                item_id: itemId,
                add_price: addPrice,
                add_quantity: addQty
            })
        });

        const data = await resp.json();
        if (resp.ok && data.status === "success") {
            const sim = data.simulation;
            document.getElementById('simResultBox').style.display = 'flex';
            document.getElementById('simPrevRate').innerText = `+${sim.prev_break_even_rate.toFixed(2)}%`;
            document.getElementById('simNewAvg').innerText = `${sim.new_avg_price.toLocaleString()} 원 (총 ${sim.new_total_qty}주)`;
            document.getElementById('simNewRate').innerText = `+${sim.break_even_rate.toFixed(2)}%`;
            document.getElementById('simImprovement').innerText = `+${sim.break_even_improvement.toFixed(2)}%p 단축`;
        } else {
            alert(data.detail || "시뮬레이션 연산에 실패했습니다.");
        }
    } catch (e) {
        alert(`통신 오류: ${e.message}`);
    }
}

// ==========================================
// 8. 최상단 지수/환율 6개월 추이 차트 모달
// ==========================================
let indexHistoryChartInstance = null;

async function openIndexChartModal(symbol, name) {
    const modal = document.getElementById('indexChartModal');
    if (!modal) return;
    modal.style.display = 'flex';

    document.getElementById('indexModalTitle').innerText = `${name} (${symbol}) 최근 6개월 추이`;
    document.getElementById('indexModalSub').innerText = `데이터 수집 중...`;

    try {
        const resp = await fetch(`/api/market/index-history?symbol=${encodeURIComponent(symbol)}`);
        if (!resp.ok) throw new Error("지수 데이터를 가져올 수 없습니다.");
        const data = await resp.json();

        if (data.status !== "success") {
            document.getElementById('indexModalSub').innerText = data.message || "데이터 없음";
            return;
        }

        const rateStr = `${data.period_rate >= 0 ? '+' : ''}${data.period_rate}%`;
        const changeStr = `${data.period_change >= 0 ? '+' : ''}${data.period_change}`;
        document.getElementById('indexModalSub').innerText = `최저: ${data.min_val.toLocaleString()} | 최고: ${data.max_val.toLocaleString()} | 6개월 변동: ${changeStr} (${rateStr})`;

        renderIndexHistoryChart(data.dates, data.closes, name);

    } catch (e) {
        console.error(e);
        document.getElementById('indexModalSub').innerText = `오류: ${e.message}`;
    }
}

// 모바일 차트 전용 X축 날짜 가로 표시 & 라벨 간소화 헬퍼 함수
function getMobileChartXAxisConfig(maxTicksDesktop = 12) {
    const isMobile = window.innerWidth <= 768;
    return {
        grid: { color: 'rgba(255, 255, 255, 0.05)' },
        ticks: {
            color: '#94a3b8',
            maxTicksLimit: isMobile ? 6 : maxTicksDesktop,
            minRotation: 0,
            maxRotation: isMobile ? 0 : 50,
            font: {
                size: isMobile ? 10 : 11
            },
            callback: function(val, index, ticks) {
                const rawLabel = this.getLabelForValue(val);
                if (!rawLabel) return '';

                // PC 화면에서는 기존 라벨 유지
                if (window.innerWidth > 768) {
                    return rawLabel;
                }

                // 모바일 화면: YYYY-MM (첫 틱/연도 변경 시) 및 MM (동일 연도 축약) 가로 표시
                const str = String(rawLabel).trim();
                const parts = str.split(/[-./]/);
                if (parts.length >= 2) {
                    const year = parts[0];
                    const month = parts[1];

                    if (index === 0) {
                        return `${year}-${month}`;
                    }

                    if (ticks && ticks[index - 1]) {
                        const prevRaw = this.getLabelForValue(ticks[index - 1].value);
                        const prevParts = String(prevRaw).split(/[-./]/);
                        if (prevParts.length >= 2 && prevParts[0] === year) {
                            return month;
                        }
                    }
                    return `${year}-${month}`;
                }
                return str;
            }
        }
    };
}

function renderIndexHistoryChart(dates, closes, name) {
    if (typeof Chart === 'undefined') {
        console.warn('[Chart] Chart.js가 아직 로드되지 않아 지수 차트 렌더링을 건너뜁니다.');
        return;
    }
    const ctx = document.getElementById('indexHistoryChart').getContext('2d');
    if (indexHistoryChartInstance) {
        indexHistoryChartInstance.destroy();
    }

    indexHistoryChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: dates,
            datasets: [{
                label: `${name} 종가`,
                data: closes,
                borderColor: '#06b6d4',
                backgroundColor: 'rgba(6, 182, 212, 0.1)',
                borderWidth: 2,
                pointRadius: 1,
                pointHoverRadius: 5,
                fill: true,
                tension: 0.1
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { labels: { color: '#94a3b8' } },
                tooltip: { mode: 'index', intersect: false }
            },
            scales: {
                x: getMobileChartXAxisConfig(12),
                y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,0.05)' } }
            }
        }
    });
}

function closeIndexChartModal() {
    const modal = document.getElementById('indexChartModal');
    if (modal) modal.style.display = 'none';
}


// ==========================================
// 9. 개별 종목 6개월 가격/추세선/거래량/MFI/RMI 4단 차트 모달
// ==========================================
let currentStockHistoryTicker = null;
let currentStockHistoryName = null;
let currentStockTimeframe = 'day';

let stockPriceTrendChartInstance = null;
let stockVolumeChartInstance = null;
let stockMfiChartInstance = null;
let stockRmiChartInstance = null;
let stockBollingerChartInstance = null;

async function openStockHistoryModal(ticker, name, timeframe = 'day') {
    currentStockHistoryTicker = ticker;
    currentStockHistoryName = name;
    currentStockTimeframe = timeframe;

    const modal = document.getElementById('stockHistoryModal');
    if (!modal) return;
    modal.style.display = 'flex';

    document.getElementById('stockHistoryTitle').innerText = `${name} (${ticker}) 6개월 추세선 · 거래량 · MFI · RMI · 볼린저밴드 차트`;

    // 탭 버튼 상태 업데이트
    ['day', 'month'].forEach(tf => {
        const btn = document.getElementById(`tfBtn${tf.charAt(0).toUpperCase() + tf.slice(1)}`);
        if (btn) {
            btn.className = `timeframe-btn ${tf === timeframe ? 'active' : ''}`;
        }
    });

    try {
        const resp = await fetch(`/api/stock/history-analysis?ticker=${ticker}&timeframe=${timeframe}`);
        if (!resp.ok) throw new Error("종목 이력 데이터를 가져올 수 없습니다.");
        const data = await resp.json();

        if (data.status !== "success") {
            alert(data.message || "차트 데이터 수집 실패");
            return;
        }

        setTimeout(() => {
            renderStockMultiCharts(data);
        }, 50);

    } catch (e) {
        console.error(e);
        alert(`차트 로딩 오류: ${e.message}`);
    }
}

function changeStockTimeframe(tf) {
    if (currentStockHistoryTicker) {
        openStockHistoryModal(currentStockHistoryTicker, currentStockHistoryName, tf);
    }
}

function renderStockMultiCharts(data) {
    if (typeof Chart === 'undefined') {
        console.warn('[Chart] Chart.js가 아직 로드되지 않아 다중 차트 렌더링을 건너뜁니다.');
        return;
    }
    const dates = data.dates || [];

    // 1. 주가 & 이동평균 추세선 차트 (MA5, MA20, MA60)
    const ctxPrice = document.getElementById('stockPriceTrendChart').getContext('2d');
    if (stockPriceTrendChartInstance) stockPriceTrendChartInstance.destroy();

    stockPriceTrendChartInstance = new Chart(ctxPrice, {
        type: 'line',
        data: {
            labels: dates,
            datasets: [
                {
                    label: '종가 (Close)',
                    data: data.closes,
                    borderColor: '#f8fafc',
                    borderWidth: 2,
                    pointRadius: 0,
                    tension: 0.1
                },
                {
                    label: 'MA5 (5일 추세선)',
                    data: data.ma5,
                    borderColor: '#ec4899',
                    borderWidth: 1.5,
                    pointRadius: 0,
                    borderDash: [2, 2]
                },
                {
                    label: 'MA20 (20일 추세선)',
                    data: data.ma20,
                    borderColor: '#f59e0b',
                    borderWidth: 1.5,
                    pointRadius: 0
                },
                {
                    label: 'MA60 (60일 추세선)',
                    data: data.ma60,
                    borderColor: '#3b82f6',
                    borderWidth: 1.5,
                    pointRadius: 0
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { labels: { color: '#94a3b8' } },
                tooltip: { mode: 'index', intersect: false }
            },
            scales: {
                x: getMobileChartXAxisConfig(12),
                y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,0.05)' } }
            }
        }
    });

    // 2. 거래량 차트
    const ctxVol = document.getElementById('stockVolumeChart').getContext('2d');
    if (stockVolumeChartInstance) stockVolumeChartInstance.destroy();

    stockVolumeChartInstance = new Chart(ctxVol, {
        type: 'bar',
        data: {
            labels: dates,
            datasets: [{
                label: '거래량 (Volume)',
                data: data.volumes,
                backgroundColor: 'rgba(0, 229, 255, 0.95)',
                borderColor: '#00e5ff',
                borderWidth: 1.5
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { labels: { color: '#f8fafc' } }
            },
            scales: {
                x: getMobileChartXAxisConfig(12),
                y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,0.05)' } }
            }
        }
    });

    // 3. MFI (Money Flow Index) 자금흐름지수 차트
    const ctxMfi = document.getElementById('stockMfiChart').getContext('2d');
    if (stockMfiChartInstance) stockMfiChartInstance.destroy();

    const mfiOverbought = dates.map(() => 80);
    const mfiOversold = dates.map(() => 20);

    stockMfiChartInstance = new Chart(ctxMfi, {
        type: 'line',
        data: {
            labels: dates,
            datasets: [
                {
                    label: 'MFI (14일 자금흐름지수)',
                    data: data.mfi,
                    borderColor: '#06b6d4',
                    backgroundColor: 'rgba(6, 182, 212, 0.1)',
                    borderWidth: 2,
                    fill: true,
                    pointRadius: 0
                },
                {
                    label: '과매수 기준 (80)',
                    data: mfiOverbought,
                    borderColor: 'rgba(245, 158, 11, 0.7)',
                    borderWidth: 1,
                    borderDash: [4, 4],
                    pointRadius: 0
                },
                {
                    label: '과매도 기준 (20)',
                    data: mfiOversold,
                    borderColor: 'rgba(56, 189, 248, 0.7)',
                    borderWidth: 1,
                    borderDash: [4, 4],
                    pointRadius: 0
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { labels: { color: '#94a3b8' } }
            },
            scales: {
                x: getMobileChartXAxisConfig(12),
                y: { min: 0, max: 100, ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,0.05)' } }
            }
        }
    });

    // 4. RMI (Relative Momentum Index) 상대모멘텀지수 차트 (MFI와 동일한 2px 라인 및 0.1 fill 적용)
    const ctxRmi = document.getElementById('stockRmiChart').getContext('2d');
    if (stockRmiChartInstance) stockRmiChartInstance.destroy();

    const rmiOverbought = dates.map(() => 70);
    const rmiOversold = dates.map(() => 30);

    stockRmiChartInstance = new Chart(ctxRmi, {
        type: 'line',
        data: {
            labels: dates,
            datasets: [
                {
                    label: 'RMI (상대모멘텀지수 14일, 4일간격)',
                    data: data.rmi || [],
                    borderColor: '#00e5ff',
                    backgroundColor: 'rgba(0, 229, 255, 0.1)',
                    borderWidth: 2,
                    fill: true,
                    pointRadius: 0
                },
                {
                    label: '과매수 기준 (70)',
                    data: rmiOverbought,
                    borderColor: 'rgba(245, 158, 11, 0.7)',
                    borderWidth: 1,
                    borderDash: [4, 4],
                    pointRadius: 0
                },
                {
                    label: '과매도 기준 (30)',
                    data: rmiOversold,
                    borderColor: 'rgba(56, 189, 248, 0.7)',
                    borderWidth: 1,
                    borderDash: [4, 4],
                    pointRadius: 0
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { labels: { color: '#94a3b8' } }
            },
            scales: {
                x: getMobileChartXAxisConfig(12),
                y: { min: 0, max: 100, ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,0.05)' } }
            }
        }
    });

    // 5. Bollinger Bands (볼린저 밴드 20일, 2.0σ) 차트
    const ctxBollinger = document.getElementById('stockBollingerChart') ? document.getElementById('stockBollingerChart').getContext('2d') : null;
    if (ctxBollinger) {
        if (stockBollingerChartInstance) stockBollingerChartInstance.destroy();

        const closes = data.closes || [];
        const ma20 = data.ma20 || [];
        const bbUpper = [];
        const bbLower = [];

        for (let i = 0; i < closes.length; i++) {
            if (i < 19) {
                bbUpper.push(null);
                bbLower.push(null);
            } else {
                const slice = closes.slice(i - 19, i + 1);
                const mean = slice.reduce((a, b) => a + b, 0) / 20;
                const variance = slice.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / 20;
                const std = Math.sqrt(variance);
                const mid = ma20[i] !== undefined ? ma20[i] : mean;
                bbUpper.push(Math.round((mid + 2 * std) * 100) / 100);
                bbLower.push(Math.round((mid - 2 * std) * 100) / 100);
            }
        }

        stockBollingerChartInstance = new Chart(ctxBollinger, {
            type: 'line',
            data: {
                labels: dates,
                datasets: [
                    {
                        label: '상단선 (Upper 2.0σ)',
                        data: bbUpper,
                        borderColor: 'rgba(239, 68, 68, 0.85)',
                        borderWidth: 1.5,
                        borderDash: [3, 3],
                        pointRadius: 0,
                        fill: false
                    },
                    {
                        label: '종가 (Close)',
                        data: closes,
                        borderColor: '#06b6d4',
                        backgroundColor: 'rgba(6, 182, 212, 0.1)',
                        borderWidth: 2,
                        pointRadius: 0,
                        fill: true
                    },
                    {
                        label: '중심선 (MA20)',
                        data: ma20,
                        borderColor: '#f59e0b',
                        borderWidth: 1.5,
                        pointRadius: 0,
                        fill: false
                    },
                    {
                        label: '하단선 (Lower 2.0σ)',
                        data: bbLower,
                        borderColor: 'rgba(16, 185, 129, 0.85)',
                        borderWidth: 1.5,
                        borderDash: [3, 3],
                        pointRadius: 0,
                        fill: false
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { labels: { color: '#94a3b8' } },
                    tooltip: { mode: 'index', intersect: false }
                },
                scales: {
                    x: getMobileChartXAxisConfig(12),
                    y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,0.05)' } }
                }
            }
        });
    }
}

function closeStockHistoryModal() {
    const modal = document.getElementById('stockHistoryModal');
    modal.style.display = 'none';
}

// 6. 개별 종목 정보(매입단가, 보유수량, 업종) 수정 모달 제어
function openEditStockModal(id, name, avgPrice, quantity, buyDate, purpose, sector) {
    document.getElementById('editItemId').value = id;
    document.getElementById('editStockName').value = name;
    document.getElementById('editAvgPrice').value = avgPrice;
    document.getElementById('editQuantity').value = quantity;
    document.getElementById('editBuyDate').value = buyDate || '';
    document.getElementById('editPurpose').value = purpose || '장기투자';
    document.getElementById('editSector').value = sector || '기타';

    document.getElementById('editStockModal').style.display = 'flex';
}

function closeEditStockModal() {
    document.getElementById('editStockModal').style.display = 'none';
}

async function submitEditStock() {
    const id = document.getElementById('editItemId').value;
    const avgPrice = parseFloat(document.getElementById('editAvgPrice').value);
    const quantity = parseInt(document.getElementById('editQuantity').value);
    const buyDate = document.getElementById('editBuyDate').value;
    const purpose = document.getElementById('editPurpose').value;
    const sector = document.getElementById('editSector').value || '기타';

    if (!avgPrice || avgPrice <= 0 || !quantity || quantity <= 0) {
        alert('평균 매수가와 보유 수량을 올바르게 입력해주세요.');
        return;
    }

    try {
        const resp = await fetch(`/api/portfolio/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avg_price: avgPrice,
                quantity: quantity,
                buy_date: buyDate,
                investment_purpose: purpose,
                sector: sector
            })
        });

        const res = await resp.json();
        if (resp.ok && res.status === 'success') {
            alert(res.message || '종목 정보(평단가/수량/업종)가 수정되었습니다.');
            closeEditStockModal();
            fetchPortfolioData(); // 포트폴리오 대시보드 실시간 자동 갱신
        } else {
            alert(`수정 실패: ${res.detail || res.error || '오류 발생'}`);
        }
    } catch (e) {
        console.error(e);
        alert(`수정 처리 중 오류가 발생했습니다: ${e.message}`);
    }
}

// ─────────────────────────────────────────────────────────────
// 📅 주요 경제 이벤트 캘린더 (향후 7일)
// ─────────────────────────────────────────────────────────────

let _calendarAllEvents = [];   // 전체 이벤트 캐시
let _calendarLoaded = false;   // 중복 로딩 방지

async function loadUpcomingCalendar() {
    if (_calendarLoaded) return;  // 이미 로딩된 경우 재호출 방지

    const listEl = document.getElementById('calendarEventsList');
    const periodEl = document.getElementById('calendarPeriodLabel');
    if (!listEl) return;

    listEl.innerHTML = '<div class="calendar-loading">📡 경제 이벤트 일정을 불러오는 중...</div>';

    try {
        const resp = await fetch('/api/calendar/upcoming?days=14');
        if (!resp.ok) throw new Error('Calendar API 오류');
        const data = await resp.json();

        if (data.status !== 'success' || !data.events || data.events.length === 0) {
            listEl.innerHTML = '<div class="calendar-empty">📭 현재 등록된 예정 이벤트가 없습니다.</div>';
            return;
        }

        _calendarAllEvents = data.events;
        _calendarLoaded = true;

        if (periodEl) {
            periodEl.textContent = `${data.period_start} ~ ${data.period_end} · 총 ${data.total_count}건`;
        }

        renderCalendarEvents('ALL');

    } catch (e) {
        console.error('Calendar load failed:', e);
        if (listEl) listEl.innerHTML = '<div class="calendar-empty">⚠️ 이벤트 일정을 불러오지 못했습니다.</div>';
    }
}

function filterCalendarEvents(category) {
    // 탭 활성화
    document.querySelectorAll('.cal-tab').forEach(btn => {
        const btnCat = btn.getAttribute('onclick')?.match(/'([^']+)'/)?.[1];
        btn.classList.toggle('active', btnCat === category);
    });
    renderCalendarEvents(category);
}

function renderCalendarEvents(filterCategory) {
    const listEl = document.getElementById('calendarEventsList');
    if (!listEl) return;

    const events = filterCategory === 'ALL'
        ? _calendarAllEvents
        : _calendarAllEvents.filter(e => e.category === filterCategory);

    if (events.length === 0) {
        listEl.innerHTML = '<div class="calendar-empty">해당 카테고리의 예정 이벤트가 없습니다.</div>';
        return;
    }

    // 날짜 그룹핑
    const grouped = {};
    events.forEach(ev => {
        const key = ev.date || '미정';
        if (!grouped[key]) grouped[key] = [];
        grouped[key].push(ev);
    });

    const importanceCfg = {
        '매우 중요': { cls: 'imp-critical', label: '🔴 매우 중요' },
        '중요': { cls: 'imp-high', label: '🟡 중요' },
        '보통': { cls: 'imp-medium', label: '⚪ 보통' },
        '참고': { cls: 'imp-low', label: '🔵 참고' },
    };

    let html = '';
    Object.keys(grouped).sort().forEach(dateKey => {
        const dayEvents = grouped[dateKey];
        const firstEv = dayEvents[0];
        const dayLabel = firstEv.day_label || '';
        const isToday = dateKey === new Date().toISOString().slice(0, 10);
        const todayBadge = isToday ? '<span class="cal-today-badge">TODAY</span>' : '';

        html += `
        <div class="cal-date-group">
            <div class="cal-date-header">
                <span class="cal-date-label">${dateKey} (${dayLabel})</span>
                ${todayBadge}
            </div>
            <div class="cal-events-in-day">
        `;

        dayEvents.forEach(ev => {
            const imp = importanceCfg[ev.importance] || { cls: 'imp-medium', label: '⚪ 보통' };
            const linkHtml = ev.source_url
                ? `<a href="${ev.source_url}" target="_blank" rel="noopener noreferrer" class="cal-source-link">관련 뉴스 🔗</a>`
                : '';
            const expectedHtml = ev.expected
                ? `<span class="cal-expected">예상: ${ev.expected}</span>`
                : '';
            const publisherHtml = ev.publisher && ev.publisher !== '고정 캘린더'
                ? `<span class="cal-publisher">${ev.publisher}</span>`
                : '';

            html += `
            <div class="cal-event-item ${imp.cls}">
                <div class="cal-event-left">
                    <span class="cal-country">${ev.country || '🌐'}</span>
                    <span class="cal-imp-badge ${imp.cls}">${imp.label}</span>
                </div>
                <div class="cal-event-body">
                    <div class="cal-event-name">${ev.event_name}</div>
                    <div class="cal-event-meta">
                        <span class="cal-category-tag">${ev.category}</span>
                        ${expectedHtml}
                        ${publisherHtml}
                        ${linkHtml}
                    </div>
                </div>
            </div>`;
        });

        html += `</div></div>`;
    });

    listEl.innerHTML = html;
}

// 12. 지수/환율 6개월 추이 차트 모달 함수
let indexChartInstance = null;

async function openIndexChartModal(symbol, name) {
    const modal = document.getElementById('indexChartModal');
    if (!modal) return;

    modal.style.display = 'flex';
    document.getElementById('indexModalTitle').innerText = `${name || symbol} 최근 6개월 변동 차트`;
    document.getElementById('indexModalSub').innerText = '데이터를 불러오는 중...';

    try {
        const resp = await fetch(`/api/market/index-history?symbol=${encodeURIComponent(symbol)}`);
        if (!resp.ok) throw new Error('지수 이력 조회 실패');
        const resData = await resp.json();

        if (resData.status !== 'success' || !resData.data) {
            document.getElementById('indexModalSub').innerText = '지수 이력 데이터를 불러올 수 없습니다.';
            return;
        }

        const data = resData.data;
        const rateText = data.period_rate >= 0 ? `+${data.period_rate}%` : `${data.period_rate}%`;
        const changeText = data.period_change >= 0 ? `+${data.period_change}` : `${data.period_change}`;

        document.getElementById('indexModalSub').innerHTML = `
            최근 종가: <b style="color:#fff">${data.latest_val ? data.latest_val.toLocaleString() : '-'}</b> &nbsp;|&nbsp; 
            6개월 최저: <b style="color:#ef4444">${data.min_val ? data.min_val.toLocaleString() : '-'}</b> &nbsp;|&nbsp; 
            6개월 최고: <b style="color:#10b981">${data.max_val ? data.max_val.toLocaleString() : '-'}</b> &nbsp;|&nbsp; 
            기간 변동: <b class="${data.period_rate >= 0 ? 'text-success' : 'text-danger'}">${changeText} (${rateText})</b>
        `;

        const canvas = document.getElementById('indexHistoryChart');
        if (!canvas || typeof Chart === 'undefined') return;
        const ctx = canvas.getContext('2d');
        if (indexChartInstance) {
            indexChartInstance.destroy();
        }

        const isPositive = data.period_rate >= 0;
        const lineGradient = ctx.createLinearGradient(0, 0, 0, 350);
        if (isPositive) {
            lineGradient.addColorStop(0, 'rgba(16, 185, 129, 0.35)');
            lineGradient.addColorStop(1, 'rgba(16, 185, 129, 0.0)');
        } else {
            lineGradient.addColorStop(0, 'rgba(239, 68, 68, 0.35)');
            lineGradient.addColorStop(1, 'rgba(239, 68, 68, 0.0)');
        }

        indexChartInstance = new Chart(ctx, {
            type: 'line',
            data: {
                labels: data.dates || [],
                datasets: [{
                    label: `${name || symbol} 종가`,
                    data: data.closes || [],
                    borderColor: isPositive ? '#10b981' : '#ef4444',
                    borderWidth: 2,
                    fill: true,
                    backgroundColor: lineGradient,
                    tension: 0.25,
                    pointRadius: 0,
                    pointHoverRadius: 5
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        mode: 'index',
                        intersect: false,
                        callbacks: {
                            label: function (context) {
                                return `종가: ${context.parsed.y ? context.parsed.y.toLocaleString() : 0}`;
                            }
                        }
                    }
                },
                scales: {
                    x: getMobileChartXAxisConfig(8),
                    y: {
                        grid: { color: 'rgba(255, 255, 255, 0.08)' },
                        ticks: { color: '#94a3b8' }
                    }
                }
            }
        });
    } catch (e) {
        console.error(e);
        document.getElementById('indexModalSub').innerText = `차트 데이터를 불러오는 중 오류가 발생했습니다: ${e.message}`;
    }
}

function closeIndexChartModal() {
    const modal = document.getElementById('indexChartModal');
    if (modal) modal.style.display = 'none';
}

// ==========================================
// 좌측 사이드바 '주식현재가' 검색 & 카드 시각화 로직
// ==========================================
let sidebarQuoteDebounceTimer = null;
let sidebarQuoteSearchSeq = 0;
let selectedSidebarTicker = "";
let selectedSidebarName = "";
let sidebarHighlightIndex = -1;

function hideSidebarQuoteSuggestions() {
    if (sidebarQuoteDebounceTimer) clearTimeout(sidebarQuoteDebounceTimer);
    const listEl = document.getElementById('sidebarQuoteCandidateList');
    if (listEl) {
        listEl.style.display = 'none';
        listEl.innerHTML = '';
    }
}

// 🛡️ 스크롤 및 외부 클릭 시 드롭다운 닫기 이벤트 핸들러
window.addEventListener('scroll', () => {
    hideSidebarQuoteSuggestions();
}, { passive: true });

document.addEventListener('click', (e) => {
    const quoteBox = document.querySelector('.sidebar-quote-box');
    if (quoteBox && !quoteBox.contains(e.target)) {
        hideSidebarQuoteSuggestions();
    }
});

function handleSidebarQuoteKeyDown(event) {
    const listEl = document.getElementById('sidebarQuoteCandidateList');
    const items = listEl ? listEl.querySelectorAll('.candidate-item') : [];

    if (event.key === 'Escape') {
        hideSidebarQuoteSuggestions();
        return;
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length > 0) {
            if (event.key === 'ArrowDown') {
                sidebarHighlightIndex = (sidebarHighlightIndex + 1) % items.length;
            } else if (event.key === 'ArrowUp') {
                sidebarHighlightIndex = (sidebarHighlightIndex - 1 + items.length) % items.length;
            }
            items.forEach((item, idx) => {
                if (idx === sidebarHighlightIndex) {
                    item.style.background = 'rgba(56, 189, 248, 0.25)';
                    item.scrollIntoView({ block: 'nearest' });
                } else {
                    item.style.background = 'transparent';
                }
            });
        }
        return;
    }

    if (event.key === 'Enter') {
        event.preventDefault();
        if (sidebarHighlightIndex >= 0 && sidebarHighlightIndex < items.length) {
            const activeItem = items[sidebarHighlightIndex];
            const name = activeItem ? activeItem.getAttribute('data-name') : null;
            const ticker = activeItem ? activeItem.getAttribute('data-ticker') : null;
            if (name && ticker) {
                selectSidebarQuoteSuggestion(name, ticker);
                return;
            }
        }
        submitSidebarQuoteSearch();
    }
}

function handleSidebarQuoteSearch(val) {
    if (sidebarQuoteDebounceTimer) clearTimeout(sidebarQuoteDebounceTimer);
    selectedSidebarTicker = ""; // 입력 변경 시 이전 선택 초기화
    selectedSidebarName = "";
    sidebarHighlightIndex = -1;

    const seq = ++sidebarQuoteSearchSeq;
    const query = String(val || '').trim();

    if (!query) {
        hideSidebarQuoteSuggestions();
        return;
    }

    // ⚡ 쾌속 반응 (30ms 초고속 디바운스)
    sidebarQuoteDebounceTimer = setTimeout(async () => {
        try {
            const resp = await fetch(`/api/qna/search-target?query=${encodeURIComponent(query)}`);
            if (!resp.ok) return;
            const data = await resp.json();

            // 🛡️ Latest Query Guard
            if (seq !== sidebarQuoteSearchSeq) return;
            const input = document.getElementById('sidebarQuoteInput');
            if (!input || input.value.trim() !== query) return;

            renderSidebarQuoteCandidates(data.candidates || []);
        } catch (e) {
            console.error("Sidebar quote search error:", e);
        }
    }, 30);
}

function renderSidebarQuoteCandidates(candidates) {
    const listEl = document.getElementById('sidebarQuoteCandidateList');
    if (!listEl) return;

    // 🛡️ ticker 기준 중복 제거 Guardrail
    const seenTickers = new Set();
    const uniqueCandidates = (candidates || []).filter(c => {
        if (!c.ticker || seenTickers.has(c.ticker)) return false;
        seenTickers.add(c.ticker);
        return true;
    });

    if (!uniqueCandidates || uniqueCandidates.length === 0) {
        listEl.innerHTML = `<div style="padding: 10px; font-size: 11px; color: #94a3b8; text-align: center;">검색 결과가 없습니다.</div>`;
        listEl.style.display = 'block';
        return;
    }

    let html = '';
    uniqueCandidates.forEach((c, idx) => {
        const isEtf = c.asset_type === 'ETF';
        const typeLabel = isEtf ? `ETF` : c.market;
        const safeName = c.name.replace(/'/g, "\\'");

        html += `
            <div class="candidate-item" 
                 data-name="${safeName}"
                 data-ticker="${c.ticker}"
                 onmousedown="event.preventDefault(); selectSidebarQuoteSuggestion('${safeName}', '${c.ticker}');"
                 onmouseover="this.style.background='rgba(56, 189, 248, 0.2)';"
                 onmouseout="this.style.background='transparent';"
                 style="padding: 10px 12px; cursor: pointer; border-bottom: 1px solid rgba(255,255,255,0.06); display: flex; align-items: center; justify-content: space-between; transition: background 0.15s ease;">
                <div style="font-size: 12px; font-weight: 700; color: var(--text-primary);">${c.name} <span style="font-size: 11px; font-weight: normal; color: #94a3b8;">(${c.ticker})</span></div>
                <span style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: rgba(56, 189, 248, 0.15); color: #38bdf8; font-weight: 600;">${typeLabel}</span>
            </div>
        `;
    });

    listEl.innerHTML = html;
    listEl.style.display = 'block';
}

function selectSidebarQuoteSuggestion(name, ticker) {
    const inputEl = document.getElementById('sidebarQuoteInput');
    if (inputEl) inputEl.value = `${name} (${ticker})`;

    selectedSidebarTicker = ticker;
    selectedSidebarName = name;

    hideSidebarQuoteSuggestions();
    submitSidebarQuoteSearch();
}

// ==========================================
// 📱 모바일 현재가 종목 검색 자동완성 전용 로직
// ==========================================
let mobileQuoteSearchSeq = 0;
let mobileQuoteDebounceTimer = null;
let selectedMobileTicker = "";
let mobileHighlightIndex = -1;

function hideMobileQuoteSuggestions() {
    if (mobileQuoteDebounceTimer) clearTimeout(mobileQuoteDebounceTimer);
    const listEl = document.getElementById('mobileQuoteCandidateList');
    if (listEl) {
        listEl.style.display = 'none';
        listEl.innerHTML = '';
    }
}

// 🛡️ 스크롤 및 외부 클릭 시 모바일 드롭다운 닫기 이벤트
window.addEventListener('scroll', () => {
    hideMobileQuoteSuggestions();
}, { passive: true });

document.addEventListener('click', (e) => {
    const mobileBox = document.querySelector('.mobile-quote-search-bar');
    if (mobileBox && !mobileBox.contains(e.target)) {
        hideMobileQuoteSuggestions();
    }
});

function handleMobileQuoteKeyDown(event) {
    const listEl = document.getElementById('mobileQuoteCandidateList');
    const items = listEl ? listEl.querySelectorAll('.candidate-item') : [];

    if (event.key === 'Escape') {
        hideMobileQuoteSuggestions();
        return;
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length > 0) {
            if (event.key === 'ArrowDown') {
                mobileHighlightIndex = (mobileHighlightIndex + 1) % items.length;
            } else if (event.key === 'ArrowUp') {
                mobileHighlightIndex = (mobileHighlightIndex - 1 + items.length) % items.length;
            }
            items.forEach((item, idx) => {
                if (idx === mobileHighlightIndex) {
                    item.style.background = 'rgba(56, 189, 248, 0.25)';
                    item.scrollIntoView({ block: 'nearest' });
                } else {
                    item.style.background = 'transparent';
                }
            });
        }
        return;
    }

    if (event.key === 'Enter') {
        event.preventDefault();
        if (mobileHighlightIndex >= 0 && mobileHighlightIndex < items.length) {
            const activeItem = items[mobileHighlightIndex];
            const name = activeItem ? activeItem.getAttribute('data-name') : null;
            const ticker = activeItem ? activeItem.getAttribute('data-ticker') : null;
            if (name && ticker) {
                selectMobileQuoteSuggestion(name, ticker);
                return;
            }
        }
        submitMobileQuoteSearch();
    }
}

function handleMobileQuoteSearch(val) {
    if (mobileQuoteDebounceTimer) clearTimeout(mobileQuoteDebounceTimer);
    selectedMobileTicker = ""; // 입력 변경 시 이전 선택 초기화
    selectedSidebarName = "";
    mobileHighlightIndex = -1;

    const seq = ++mobileQuoteSearchSeq;
    const query = String(val || '').trim();

    if (!query) {
        hideMobileQuoteSuggestions();
        return;
    }

    // ⚡ 쾌속 반응 (30ms 초고속 디바운스)
    mobileQuoteDebounceTimer = setTimeout(async () => {
        try {
            const resp = await fetch(`/api/qna/search-target?query=${encodeURIComponent(query)}`);
            if (!resp.ok) return;
            const data = await resp.json();

            // 🛡️ Latest Query Guard
            if (seq !== mobileQuoteSearchSeq) return;
            const input = document.getElementById('mobileQuoteInput');
            if (!input || input.value.trim() !== query) return;

            renderMobileQuoteCandidates(data.candidates || []);
        } catch (e) {
            console.error("Mobile quote search error:", e);
        }
    }, 30);
}

function renderMobileQuoteCandidates(candidates) {
    const listEl = document.getElementById('mobileQuoteCandidateList');
    if (!listEl) return;

    const seenTickers = new Set();
    const uniqueCandidates = (candidates || []).filter(c => {
        if (!c.ticker || seenTickers.has(c.ticker)) return false;
        seenTickers.add(c.ticker);
        return true;
    });

    if (!uniqueCandidates || uniqueCandidates.length === 0) {
        listEl.innerHTML = `<div style="padding: 10px; font-size: 11px; color: #94a3b8; text-align: center;">검색 결과가 없습니다.</div>`;
        listEl.style.display = 'block';
        return;
    }

    let html = '';
    uniqueCandidates.forEach(item => {
        const isEtf = item.asset_type === 'ETF' || item.type === 'ETF';
        const typeBadge = isEtf
            ? `<span style="background: rgba(168, 85, 247, 0.2); color: #c084fc; font-size: 10px; padding: 2px 6px; border-radius: 4px; font-weight: 700; margin-left: 6px;">ETF</span>`
            : `<span style="background: rgba(56, 189, 248, 0.2); color: #38bdf8; font-size: 10px; padding: 2px 6px; border-radius: 4px; font-weight: 700; margin-left: 6px;">${item.market || 'KOSPI'}</span>`;

        const escapedName = (item.name || '').replace(/'/g, "\\'");
        html += `
            <div class="candidate-item" 
                 data-name="${escapedName}"
                 data-ticker="${item.ticker}"
                 onclick="selectMobileQuoteSuggestion('${escapedName}', '${item.ticker}')"
                 style="padding: 10px 12px; cursor: pointer; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(255,255,255,0.05); transition: background 0.15s;">
                <div style="display: flex; align-items: center; gap: 4px;">
                    <span style="font-size: 12px; font-weight: 700; color: var(--text-color, #e2e8f0);">${item.name}</span>
                    ${typeBadge}
                </div>
                <span style="font-size: 11px; color: #94a3b8; font-family: monospace;">${item.ticker}</span>
            </div>
        `;
    });

    listEl.innerHTML = html;
    listEl.style.display = 'block';
}

function selectMobileQuoteSuggestion(name, ticker) {
    const mobileInput = document.getElementById('mobileQuoteInput');
    if (mobileInput) {
        mobileInput.value = `${name} (${ticker})`;
    }
    selectedMobileTicker = ticker;
    selectedSidebarName = name;
    hideMobileQuoteSuggestions();
}

function cancelInFlightQuoteSearch() {
    quoteFetchSeq += 1;
    if (quoteAbortController) {
        try {
            quoteAbortController.abort();
        } catch (err) {
            // ignore abort error
        }
        quoteAbortController = null;
    }
    isQuoteAnalysisOpen = false;
}

function extractCleanQuoteQuery(rawQuery, selectedTicker) {
    if (selectedTicker && String(selectedTicker).trim()) {
        return String(selectedTicker).trim();
    }
    const trimmed = String(rawQuery || '').trim();
    const parenMatch = trimmed.match(/\(([0-9A-Z]{6})\)\s*$/i);
    if (parenMatch && parenMatch[1]) {
        return parenMatch[1].toUpperCase();
    }
    return trimmed;
}

function isAnySecondaryModalOpen() {
    const modalIds = [
        'detailModal',
        'stockHistoryModal',
        'indicatorHelpModal',
        'addStockModal',
        'editStockModal',
        'simModal',
        'indexChartModal'
    ];
    return modalIds.some(id => {
        const el = document.getElementById(id);
        return el && el.style.display && el.style.display !== 'none';
    });
}

function closeTopSecondaryModal() {
    const modalClosePairs = [
        ['indicatorHelpModal', typeof closeIndicatorHelpModal === 'function' ? closeIndicatorHelpModal : null],
        ['detailModal', typeof closeDetailModal === 'function' ? closeDetailModal : null],
        ['stockHistoryModal', typeof closeStockHistoryModal === 'function' ? closeStockHistoryModal : null],
        ['indexChartModal', typeof closeIndexChartModal === 'function' ? closeIndexChartModal : null],
        ['addStockModal', typeof closeAddStockModal === 'function' ? closeAddStockModal : null],
        ['editStockModal', typeof closeEditStockModal === 'function' ? closeEditStockModal : null],
        ['simModal', typeof closeSimModal === 'function' ? closeSimModal : null]
    ];
    for (const [id, closeFn] of modalClosePairs) {
        const el = document.getElementById(id);
        if (el && el.style.display && el.style.display !== 'none') {
            if (closeFn) closeFn();
            else el.style.display = 'none';
            return true;
        }
    }
    return false;
}

function handleSingleQuoteBackdropClick(event) {
    const resultArea = document.getElementById('singleQuoteResultArea');
    if (!resultArea || !resultArea.classList.contains('pc-quote-modal-open')) return;
    if (event && event.target === resultArea) {
        closeSingleQuoteResult();
    }
}
window.handleSingleQuoteBackdropClick = handleSingleQuoteBackdropClick;

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (isAnySecondaryModalOpen()) return;
        const resultArea = document.getElementById('singleQuoteResultArea');
        if (resultArea && resultArea.classList.contains('pc-quote-modal-open') && resultArea.style.display !== 'none') {
            closeSingleQuoteResult();
        }
    }
});

function submitMobileQuoteSearch() {
    hideMobileQuoteSuggestions();
    const mobileInput = document.getElementById('mobileQuoteInput');
    const sidebarInput = document.getElementById('sidebarQuoteInput');
    const mobileVal = mobileInput ? mobileInput.value.trim() : '';
    if (!mobileVal) {
        alert('조회할 종목명 또는 종목코드를 입력해주세요.');
        if (mobileInput) mobileInput.focus();
        return;
    }
    if (sidebarInput) {
        sidebarInput.value = mobileVal;
    }
    submitSidebarQuoteSearch({
        source: 'MOBILE_BAR',
        rawQuery: mobileVal,
        explicitTicker: selectedMobileTicker
    });
}

async function submitSidebarQuoteSearch(options = {}) {
    hideSidebarQuoteSuggestions();
    hideMobileQuoteSuggestions();

    const isFromMobileBar = Boolean(options && options.source === 'MOBILE_BAR');
    const sidebarInput = document.getElementById('sidebarQuoteInput');
    const mobileInput = document.getElementById('mobileQuoteInput');

    const rawQuery = isFromMobileBar
        ? (options.rawQuery !== undefined ? String(options.rawQuery).trim() : (mobileInput ? mobileInput.value.trim() : ''))
        : (sidebarInput ? sidebarInput.value.trim() : (mobileInput ? mobileInput.value.trim() : ''));

    if (!rawQuery) {
        alert('조회할 종목명 또는 종목코드를 입력해주세요.');
        const focusTarget = isFromMobileBar ? mobileInput : sidebarInput;
        if (focusTarget) focusTarget.focus();
        return;
    }

    // 모바일/PC 입력창 텍스트 동기화
    if (isFromMobileBar && sidebarInput && sidebarInput.value.trim() !== rawQuery) {
        sidebarInput.value = rawQuery;
    } else if (!isFromMobileBar && mobileInput && mobileInput.value.trim() !== rawQuery) {
        mobileInput.value = rawQuery;
    }

    const activeSelectedTicker = isFromMobileBar
        ? (options.explicitTicker || selectedMobileTicker || selectedSidebarTicker)
        : (selectedSidebarTicker || selectedMobileTicker);

    const targetQuery = extractCleanQuoteQuery(rawQuery, activeSelectedTicker);

    // 기존 진행 중인 요청이 있으면 즉시 중단하고 새 시퀀스 발급 (중복 클릭 및 응답 역전 방지)
    if (quoteAbortController) {
        try {
            quoteAbortController.abort();
        } catch (err) {
            // ignore
        }
    }
    const reqSeq = ++quoteFetchSeq;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    quoteAbortController = controller;
    isQuoteAnalysisOpen = true;

    const isMobileMode = isFromMobileBar || (currentAssetType === 'QUOTE') || (window.innerWidth <= 768);

    const resultArea = document.getElementById('singleQuoteResultArea');
    const dialogBox = document.getElementById('singleQuoteDialogBox');
    const mobileSearchBar = document.getElementById('mobileQuoteSearchBar');
    const emptyGuide = document.getElementById('mobileQuoteEmptyGuide');
    const resultHeader = document.getElementById('singleQuoteResultHeader');
    const container = document.getElementById('singleQuoteCardContainer');
    const titleElem = document.getElementById('singleQuoteResultTitle');

    if (!isMobileMode) {
        // 🖥️ PC 모드: 현재 메뉴 화면(STOCK/ETF/QNA/FORWARD_TEST/EVENT_LINK) 및 스크롤 위치 유지 + 독립 모달 팝업 표시
        if (resultArea) {
            resultArea.classList.add('pc-quote-modal-open');
            resultArea.style.display = 'flex';
        }
        if (mobileSearchBar) mobileSearchBar.style.display = 'none';
        if (emptyGuide) emptyGuide.style.display = 'none';
        if (resultHeader) resultHeader.style.display = 'flex';
        if (container) container.style.display = 'block';
        if (dialogBox) dialogBox.scrollTop = 0;
    } else {
        // 📱 모바일 모드: 다른 모든 메뉴 영역을 숨기고 현재가(QUOTE) 화면만 단독 표시
        if (currentAssetType !== 'QUOTE') {
            quoteEntryAssetType = currentAssetType;
            currentAssetType = 'QUOTE';
        } else if (!quoteEntryAssetType) {
            quoteEntryAssetType = 'QUOTE';
        }
        document.querySelectorAll('.mobile-nav-btn').forEach(el => el.classList.remove('active'));
        const mBtn = document.getElementById('mNavQuote');
        if (mBtn) mBtn.classList.add('active');

        const portfolioView = document.getElementById('portfolioDashboardView');
        const qaView = document.getElementById('qaDashboardView');
        const eventLinkView = document.getElementById('eventLinkDashboardView');
        const ftSection = document.getElementById('forwardTestSection');
        const toolbarActions = document.getElementById('portfolioActionToolbar');

        if (portfolioView) portfolioView.style.display = 'none';
        if (qaView) qaView.style.display = 'none';
        if (eventLinkView) eventLinkView.style.display = 'none';
        if (ftSection) ftSection.style.display = 'none';
        if (toolbarActions) toolbarActions.style.display = 'none';

        if (resultArea) {
            resultArea.classList.remove('pc-quote-modal-open');
            resultArea.style.display = 'block';
        }
        if (mobileSearchBar) mobileSearchBar.style.display = 'block';
        if (emptyGuide) emptyGuide.style.display = 'none';
        if (resultHeader) resultHeader.style.display = 'flex';
        if (container) container.style.display = 'block';
    }

    if (titleElem) {
        titleElem.innerText = `'${rawQuery}' 현재가 & TODAY ACTION 분석 중...`;
    }
    if (container) {
        container.innerHTML = `<div class="loading-box">🔎 '${rawQuery}' 실시간 시세 및 수급/TODAY ACTION 데이터를 분석 중입니다...</div>`;
    }

    try {
        const fetchOpts = controller ? { signal: controller.signal } : {};
        const resp = await fetch(`/api/decision/analyze?ticker=${encodeURIComponent(targetQuery)}`, fetchOpts);

        // 닫기 또는 메뉴 이동, 후속 요청 발생 시 이전 비동기 응답 무시
        if (reqSeq !== quoteFetchSeq || !isQuoteAnalysisOpen) return;

        if (!resp.ok) throw new Error("종목 정보를 불러올 수 없습니다.");
        const resData = await resp.json();

        if (reqSeq !== quoteFetchSeq || !isQuoteAnalysisOpen) return;

        if (resData.status !== "success" || !resData.data) {
            if (titleElem) titleElem.innerText = `주식현재가 & TODAY ACTION 조회 결과`;
            if (container) {
                container.innerHTML = `<div class="loading-box text-danger">⚠️ '${rawQuery}' 종목 데이터를 찾을 수 없습니다. 종목명 또는 코드를 정확히 입력해주세요.</div>`;
            }
            return;
        }

        const data = resData.data;
        const name = resData.name || selectedSidebarName || rawQuery;
        const ticker = resData.ticker || targetQuery;

        if (titleElem) titleElem.innerText = `${name} (${ticker}) 주식현재가 & TODAY ACTION 분석`;
        renderSingleQuoteCard(data, ticker, name, resData.fundamental_state);

        if (isMobileMode && resultHeader) {
            resultHeader.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else if (!isMobileMode && dialogBox) {
            dialogBox.scrollTop = 0;
        }

    } catch (e) {
        if (e && e.name === 'AbortError') return;
        if (reqSeq !== quoteFetchSeq || !isQuoteAnalysisOpen) return;
        console.error("Sidebar quote fetch error:", e);
        if (titleElem) titleElem.innerText = `주식현재가 & TODAY ACTION 조회 오류`;
        if (container) {
            container.innerHTML = `<div class="loading-box text-danger">⚠️ 종목 조회 중 오류가 발생했습니다: ${e.message}</div>`;
        }
    } finally {
        if (quoteAbortController === controller) {
            quoteAbortController = null;
        }
    }
}

function renderTimingAnalysisHTML(timing) {
    if (!timing || timing.status === "error") return '';

    const badgeClass = timing.badge_class || 'HOLD';
    const decision = timing.overall_decision || '관망';
    const guide = timing.summary_guide || '';
    const reasons = timing.reasons || [];
    const reasonsListHtml = reasons.map(r => `<li style="list-style: none; position: relative; padding-left: 18px; margin-bottom: 6px; font-size: 12.5px; line-height: 1.65;"><span style="position: absolute; left: 0;">📌</span> ${r}</li>`).join('');

    const bb = timing.bollinger_bands || {};
    const macd = timing.macd || {};
    const stoch = timing.stochastic_slow || {};

    return `
        <!-- 우측 2차 하위 섹션: ⚡ 매매 타이밍 보조지표 & 판정 사유 리포트 -->
        <div class="quant-sub-section timing-sub-section">
            <div>
                <div class="timing-header-flex">
                    <h5 class="quant-sub-title text-purple" style="margin: 0;">⚡ 매매 타이밍 보조지표</h5>
                    <span class="timing-badge ${badgeClass}">${decision}</span>
                </div>
                
                ${guide ? `<div class="timing-guide-banner">💡 ${guide}</div>` : ''}

                <!-- 판정 사유 상세 리스트 -->
                <div class="timing-reasons-list-box">
                    <div class="timing-reasons-title">📌 지표별 상세 판정 사유</div>
                    <ul class="quant-hierarchy-ul timing-ul">
                        ${reasonsListHtml || '<li>보조지표 관망 영역 유지</li>'}
                    </ul>
                </div>
            </div>

            <!-- 3대 보조지표 수치 칩 그리드 -->
            <div class="timing-chips-grid">
                <div class="timing-chip">
                    <span class="timing-chip-lbl">볼린저 밴드 (20, 2.0)</span>
                    <span class="timing-chip-val">${bb.signal === 'BUY' ? '🟢 하단반등 (매수)' : (bb.signal === 'SELL' ? '🔴 상단이탈 (매도)' : '🟡 중심안착')}</span>
                </div>
                <div class="timing-chip">
                    <span class="timing-chip-lbl">MACD (12, 26, 9)</span>
                    <span class="timing-chip-val">${macd.signal === 'BUY' ? '🟢 골든크로스' : (macd.signal === 'SELL' ? '🔴 데드크로스' : '🟡 수렴관망')}</span>
                </div>
                <div class="timing-chip">
                    <span class="timing-chip-lbl">스토캐스틱 (14, 3, 3)</span>
                    <span class="timing-chip-val">${stoch.signal === 'BUY' ? '🟢 과매도탈출' : (stoch.signal === 'SELL' ? '🔴 과매수이탈' : '🟡 적정구간')}</span>
                </div>
            </div>
        </div>
    `;
}

// ❓ 퀀트 보조지표 설명 도움말 모달 오픈/클로즈
function openIndicatorHelpModal() {
    const modal = document.getElementById('indicatorHelpModal');
    if (modal) modal.style.display = 'flex';
}

function closeIndicatorHelpModal() {
    const modal = document.getElementById('indicatorHelpModal');
    if (modal) modal.style.display = 'none';
}

// 실제 적용된 매매판단 엔진 버전 뱃지 (API engine_version 동적 표시, 하드코딩 금지)
function formatEngineVersionBadge(engineVersion) {
    if (!engineVersion) return '';
    const v = String(engineVersion).trim().toUpperCase();
    if (v === 'V2') {
        return `<span title="V2 매매판단 엔진 적용" style="font-size: 11px; font-weight: 800; padding: 2px 7px; border-radius: 10px; background: rgba(16, 185, 129, 0.16); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.4); letter-spacing: 0.3px;">V2</span>`;
    }
    if (v === 'V1_FALLBACK') {
        return `<span title="V2 오류로 V1 엔진 자동 복귀" style="font-size: 11px; font-weight: 800; padding: 2px 7px; border-radius: 10px; background: rgba(245, 158, 11, 0.18); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.45); letter-spacing: 0.3px;">V1(자동복귀)</span>`;
    }
    if (v === 'V1') {
        return `<span title="V1 매매판단 엔진 적용" style="font-size: 11px; font-weight: 800; padding: 2px 7px; border-radius: 10px; background: rgba(148, 163, 184, 0.18); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.4); letter-spacing: 0.3px;">V1</span>`;
    }
    return `<span style="font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 10px; background: rgba(148, 163, 184, 0.15); color: #cbd5e1;">${escapeHtml(v)}</span>`;
}

// 🎯 5가지 액션 뱃지 세트 (해당되는 1건은 진하고 크게, 나머지 4건은 연하고 작게)
function render5ActionStepBar(currentDecisionKey) {
    const steps = [
        { key: 'BUY', label: '강력매수', icon: '🚀', class: 'BUY' },
        { key: 'AVERAGE', label: '매수', icon: '📈', class: 'AVERAGE' },
        { key: 'HOLD', label: '관망', icon: '⚖️', class: 'HOLD' },
        { key: 'REDUCE', label: '매도', icon: '📉', class: 'REDUCE' },
        { key: 'TAKE PROFIT', label: '강력매도', icon: '🚨', class: 'TAKE_PROFIT' }
    ];

    let activeKey = 'HOLD';
    if (currentDecisionKey) {
        const u = String(currentDecisionKey).trim();
        if (u === 'EXECUTION_BLOCKED' || u.includes('거래정지')) {
            return `<div class="action-5step-bar" style="display: inline-flex; align-items: center; gap: 6px; background: rgba(239, 68, 68, 0.16) !important; border: 1px solid rgba(239, 68, 68, 0.5) !important; padding: 5px 12px; border-radius: 20px;"><span class="action-step-item active REDUCE" style="font-size: 13px !important; font-weight: 800 !important; color: #f87171 !important;">⛔ 거래정지 (매매실행 불가)</span></div>`;
        }
        if (u.includes('강력매수') || u.includes('STRONG_BUY') || u === 'BUY') {
            activeKey = 'BUY';
        } else if (u.includes('강력매도') || u.includes('STRONG_SELL') || u.includes('TAKE') || u.includes('익절')) {
            activeKey = 'TAKE PROFIT';
        } else if (u.includes('분할매수') || u.includes('물타기') || u.includes('AVERAGE') || u.includes('매수 검토') || u === '매수') {
            activeKey = 'AVERAGE';
        } else if (u.includes('비중') || u.includes('축소') || u.includes('REDUCE') || u === '매도' || u.includes('손절')) {
            activeKey = 'REDUCE';
        } else {
            activeKey = 'HOLD';
        }
    }

    const itemsHtml = steps.map(s => {
        const isActive = s.key === activeKey;
        if (isActive) {
            return `<span class="action-step-item active ${s.class}" style="font-size: 13.5px !important; font-weight: 800 !important; opacity: 1 !important; filter: none !important; padding: 5px 12px !important; border-radius: 14px !important; transform: scale(1.1) !important; margin: 0 4px !important;">${s.icon} ${s.label}</span>`;
        } else {
            return `<span class="action-step-item" style="font-size: 10px !important; font-weight: 600 !important; opacity: 0.25 !important; filter: grayscale(0.8) !important; padding: 2px 6px !important; color: #64748b !important;">${s.icon} ${s.label}</span>`;
        }
    }).join(' <span style="color: #64748b; font-size: 10px;">|</span> ');

    return `<div class="action-5step-bar" style="display: inline-flex; align-items: center; gap: 4px; background: rgba(226, 232, 240, 0.16) !important; border: 1px solid rgba(226, 232, 240, 0.3) !important; padding: 4px 10px; border-radius: 20px;">( ${itemsHtml} )</div>`;
}

function renderSingleQuoteCard(data, ticker, name, fundamentalState) {
    const container = document.getElementById('singleQuoteCardContainer');
    if (!container) return;

    const flow = data.flow_analysis || {};
    const tech = data.technical_analysis || {};
    const dec = data.decision || {};
    const timing = data.timing_analysis || {};

    const curPrice = tech.latest_close || 0;
    const supportLevel = tech.support_level || 0;
    const resistanceLevel = tech.resistance_level || 0;

    const reasons = dec.ai_reasons || ["외국인 및 기관 수급 모니터링 필요"];
    const flowReasonText = reasons.join(' / ');

    const timingReasons = timing.reasons || ["보조지표 관망 영역 유지"];
    const timingReasonText = timingReasons.join(' / ');

    const marketVal = tech.market || data.market || (tech.relative_strength_analysis && tech.relative_strength_analysis.benchmark) || 'KOSPI';
    const marketClass = marketVal.toLowerCase();

    // 기관 동조화 텍스트 안전 추출 ([object Object] 버그 방지)
    let concurrencyText = 'N/A';
    if (typeof flow.concurrency === 'object' && flow.concurrency !== null) {
        concurrencyText = flow.concurrency.label || flow.concurrency.code || 'N/A';
    } else if (flow.concurrency) {
        concurrencyText = String(flow.concurrency);
    }

    // Escape quotes for safe JS inline calls
    const safeTicker = String(ticker).replace(/'/g, "\\'");
    const safeName = String(name).replace(/'/g, "\\'");

    // 5가지 액션 뱃지 바 HTML (선택된 항목 하이라이트)
    let finalDecisionKey = 'HOLD';
    if (typeof dec === 'string') {
        finalDecisionKey = dec;
    } else if (dec && typeof dec.decision === 'string') {
        finalDecisionKey = dec.decision;
    } else if (dec && dec.decision && typeof dec.decision.decision === 'string') {
        finalDecisionKey = dec.decision.decision;
    } else if (timing && timing.overall_decision) {
        finalDecisionKey = timing.overall_decision;
    }

    const action5StepBarHtml = render5ActionStepBar(finalDecisionKey);

    const bb = timing.bollinger_bands || {};
    const macd = timing.macd || {};
    const stoch = timing.stochastic_slow || {};

    let bbText = `볼린저밴드(20, 2.0) ${bb.detail || (bb.signal === 'BUY' ? '하단반등' : (bb.signal === 'SELL' ? '상단이탈' : '중심안착'))}`;
    if (bb.lower_band && bb.upper_band) {
        bbText += ` (하단 ${Math.round(bb.lower_band).toLocaleString()}원 / 상단 ${Math.round(bb.upper_band).toLocaleString()}원)`;
    }

    let macdText = `MACD(12, 26, 9) ${macd.detail || (macd.signal === 'BUY' ? '골든크로스' : (macd.signal === 'SELL' ? '데드크로스' : '수렴관망'))}`;
    if (macd.histogram != null) {
        macdText += ` (${macd.histogram > 0 ? '+' : ''}${Math.round(macd.histogram)})`;
    }

    let stochText = `스토캐스틱(14, 3, 3) ${stoch.detail || (stoch.signal === 'BUY' ? '과매도탈출' : (stoch.signal === 'SELL' ? '과매수이탈' : '적정구간'))}`;
    if (stoch.k_value != null) {
        stochText += ` (%K: ${Math.round(stoch.k_value)})`;
    }

    const detailedTimingText = `${bbText} / ${macdText} / ${stochText}`;

    const cardHtml = `
        <div class="stock-card quote-result-card" id="stock-card-quote-${safeTicker}" style="border: 1px solid var(--accent-cyan); box-shadow: 0 4px 24px rgba(6, 182, 212, 0.18); padding: 14px 16px;">
            
            <!-- 📌 1번 줄 (Header): 종목명, 실시간 현재가, TODAY ACTION FCS, 5가지 액션 바 & ❓ 정사각형 도움말 버튼 -->
            <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; border-bottom: 1px solid rgba(255,255,255,0.08); padding-bottom: 10px; margin-bottom: 10px;">
                <!-- 좌측: 종목명, 시장구분, 종목코드, 실시간현재가 -->
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                    <h3 class="stock-name-text" style="font-size: 20px; color: var(--accent-cyan); font-weight: 800; margin: 0;">${name}</h3>
                    <span class="market-tag ${marketClass}">${marketVal}</span>
                    <span style="font-size: 13px; font-weight: 600; color: #94a3b8;">${ticker}</span>
                    <span style="font-size: 19px; font-weight: 800; color: #38bdf8; margin-left: 6px;">${curPrice.toLocaleString()}원</span>
                </div>

                <!-- 우측: TODAY ACTION & FFCS, 실제 적용 엔진 버전, 5가지 액션 뱃지 바 -->
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                    <div style="font-size: 15px; color: #f97316; font-weight: 800; letter-spacing: 0.3px; text-shadow: 0 0 10px rgba(249, 115, 22, 0.35); display: inline-flex; align-items: center; gap: 6px;">
                        ⚡ TODAY ACTION ${formatEngineVersionBadge(dec.engine_version)} <span style="color: #38bdf8; font-size: 15px; font-weight: 800;">FFCS: ${flow.ffcs_score != null ? flow.ffcs_score : '-'}점</span>
                    </div>

                    <!-- 5가지 액션 차등 하이라이트 바 (해당 1건 크게/진하게, 나머지 연하게) -->
                    ${action5StepBarHtml}
                </div>
            </div>

            <!-- 📌 2번 줄: AI 수급 & 투자 판단 근거 (압핀 📌 아이콘 적용 & 숫자 포함 상세 지표) -->
            <div style="background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 10px; padding: 10px 14px; margin-bottom: 10px;">
                <h4 style="font-size: 14px; font-weight: 800; color: #f8fafc; margin: 0 0 8px 0; display: flex; align-items: center; gap: 6px;">
                    🤖 AI 수급 & 투자 판단 근거
                </h4>
                
                <div style="display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; color: #e2e8f0; line-height: 1.55;">
                    <div style="display: flex; align-items: flex-start; gap: 6px;">
                        <span>📌</span>
                        <span style="font-weight: 500;">${flowReasonText}</span>
                    </div>
                    <div style="display: flex; align-items: flex-start; gap: 6px;">
                        <span>📌</span>
                        <span style="font-weight: 500; color: #e0e7ff;">${detailedTimingText}</span>
                    </div>
                </div>
                ${renderStepAnalysisSummaryHTML(tech, flow)}
            </div>

            <!-- 📌 3번 줄: 수급 & 점수 지표 (밀착 및 항시 오픈) -->
            <div style="background: rgba(15, 23, 42, 0.4); border: 1px solid rgba(255, 255, 255, 0.06); border-radius: 10px; padding: 10px 12px; margin-bottom: 10px;">
                <div class="scores-row" style="margin-top: 0;">
                    <div class="score-badge-item">
                        <span class="s-lbl">Buy Score</span>
                        <span class="s-val text-success">${dec.buy_score || 0}점</span>
                    </div>
                    <div class="score-badge-item">
                        <span class="s-lbl">Sell Score</span>
                        <span class="s-val text-danger">${dec.sell_score || 0}점</span>
                    </div>
                    <div class="score-badge-item">
                        <span class="s-lbl">Watering Score</span>
                        <span class="s-val text-primary">${dec.watering_score || 0}점</span>
                    </div>
                </div>
            </div>

            <!-- 📌 3.5번 줄: 기업 재무 상태 섹션 (F7) -->
            ${renderFundamentalStateCardHTML(fundamentalState)}

            <!-- 📌 4번 줄: 2가지 분석 모달 버튼 (밀착) -->
            <div class="card-footer" style="display: flex; gap: 10px; justify-content: space-between; flex-wrap: wrap; margin-top: 6px;">
                <button class="btn-detail" onclick="openStockHistoryModal('${safeTicker}', '${safeName}')" style="flex: 1; min-height: 40px; font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 6px; background: rgba(56, 189, 248, 0.15); border: 1px solid #38bdf8; color: #38bdf8;">
                    📈 6개월 추세선 & MFI 차트
                </button>
                <button class="btn-detail" onclick="openDetailModal('${safeTicker}', '${safeName}', 'flow')" style="flex: 1; min-height: 40px; font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 6px;">
                    📊 수급 동향
                </button>
            </div>
        </div>
    `;

    container.innerHTML = cardHtml;
}

function closeSingleQuoteResult() {
    cancelInFlightQuoteSearch();

    const resultArea = document.getElementById('singleQuoteResultArea');
    const mobileSearchBar = document.getElementById('mobileQuoteSearchBar');
    const emptyGuide = document.getElementById('mobileQuoteEmptyGuide');
    const resultHeader = document.getElementById('singleQuoteResultHeader');
    const container = document.getElementById('singleQuoteCardContainer');

    const isPcModal = Boolean(
        resultArea &&
        resultArea.classList.contains('pc-quote-modal-open') &&
        currentAssetType !== 'QUOTE'
    );

    if (container) {
        container.innerHTML = '';
    }

    if (isPcModal) {
        // 🖥️ PC 모드: 현재가 팝업 모달만 닫고 기존 메뉴 화면/스크롤/입력 상태 100% 보존
        resultArea.classList.remove('pc-quote-modal-open');
        resultArea.style.display = 'none';
        return;
    }

    // 📱 모바일 모드: 개별종목(STOCK) 등으로 이동하지 않고 현재가(QUOTE) 검색 화면으로 즉시 복귀
    currentAssetType = 'QUOTE';
    quoteEntryAssetType = 'QUOTE';

    document.querySelectorAll('.mobile-nav-btn').forEach(el => el.classList.remove('active'));
    const mBtn = document.getElementById('mNavQuote');
    if (mBtn) mBtn.classList.add('active');

    const portfolioView = document.getElementById('portfolioDashboardView');
    const qaView = document.getElementById('qaDashboardView');
    const eventLinkView = document.getElementById('eventLinkDashboardView');
    const ftSection = document.getElementById('forwardTestSection');
    const toolbarActions = document.getElementById('portfolioActionToolbar');

    if (portfolioView) portfolioView.style.display = 'none';
    if (qaView) qaView.style.display = 'none';
    if (eventLinkView) eventLinkView.style.display = 'none';
    if (ftSection) ftSection.style.display = 'none';
    if (toolbarActions) toolbarActions.style.display = 'none';

    if (resultArea) {
        resultArea.classList.remove('pc-quote-modal-open');
        resultArea.style.display = 'block';
    }
    if (mobileSearchBar) mobileSearchBar.style.display = 'block';
    if (resultHeader) resultHeader.style.display = 'none';
    if (container) container.style.display = 'none';
    if (emptyGuide) emptyGuide.style.display = 'block';
}

// =========================================================
// 🧪 7차 Forward Test 전진검증 UI 대시보드 로직
// =========================================================
let isForwardEvaluationRunning = false;

/**
 * 🧪 Forward Test 성숙 신호 자동 동기화
 * - In-flight Guard (isForwardEvaluationRunning) 적용으로 동일 시점 중복 요청 및 탭 연타 방지
 * - Fail-safe: 서버 오류나 네트워크 단절 시에도 대시보드 조회가 중단되지 않음
 */
async function syncForwardTestOutcomes() {
    if (isForwardEvaluationRunning) return;
    isForwardEvaluationRunning = true;
    try {
        const resp = await fetch('/api/forward-test/evaluate', { method: 'POST' });
        if (!resp.ok) {
            console.warn(`[ForwardTest] Auto-sync evaluate returned status ${resp.status}`);
        }
    } catch (e) {
        console.warn('[ForwardTest] Auto-sync evaluate failed (fail-safe proceeding to dashboard):', e);
    } finally {
        isForwardEvaluationRunning = false;
    }
}

async function loadForwardTestDashboard() {
    try {
        const resp = await fetch('/api/forward-test/dashboard');
        if (!resp.ok) return;
        const jsonRes = await resp.json();
        if (jsonRes.status !== "success" || !jsonRes.data) return;

        const data = jsonRes.data;

        // 1. KPI 4대 요약 카드
        const totalEl = document.getElementById('ftTotalSignals');
        const samplesEl = document.getElementById('ftCompletedSamples');
        const buyRateEl = document.getElementById('ftBuyWinRate');
        const maxLossEl = document.getElementById('ftMaxLoss');

        if (totalEl) totalEl.innerText = `${data.total_signals.toLocaleString()}건`;

        const comp = data.completed_samples || {};
        if (samplesEl) samplesEl.innerText = `5D: ${comp['5D'] || 0}건 / 10D: ${comp['10D'] || 0}건 / 20D: ${comp['20D'] || 0}건`;

        const buy5d = (data.decision_stats && data.decision_stats['BUY'] && data.decision_stats['BUY']['5D']) || {};
        if (buyRateEl) {
            const sc = buy5d.sample_count || 0;
            if (sc === 0) {
                buyRateEl.innerText = "표본 부족 (0건)";
            } else {
                const wr = buy5d.win_rate !== undefined ? buy5d.win_rate : 0.0;
                const ret = buy5d.avg_return !== undefined ? buy5d.avg_return : 0.0;
                buyRateEl.innerText = `${wr.toFixed(1)}% (${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%)`;
            }
        }

        if (maxLossEl) {
            const sc = buy5d.sample_count || 0;
            if (sc === 0) {
                maxLossEl.innerText = "표본 부족";
            } else {
                const ml = buy5d.max_loss !== undefined ? buy5d.max_loss : 0.0;
                maxLossEl.innerText = `${ml.toFixed(2)}%`;
            }
        }

        // 2. 핵심 3대 신호 추적 카드
        const coreGrid = document.getElementById('ftCoreSignalGrid');
        if (coreGrid && data.core_signal_stats) {
            let coreHtml = '';
            Object.keys(data.core_signal_stats).forEach(key => {
                const item = data.core_signal_stats[key];
                const fmtPeriod = (st) => {
                    const sc = st.sample_count || 0;
                    if (sc === 0) return `<span style="color:#94a3b8;">표본 부족 (0개)</span>`;
                    return `${st.win_rate || 0}% (${st.avg_return >= 0 ? '+' : ''}${st.avg_return || 0}%) | 표본 ${sc}개`;
                };

                coreHtml += `
                    <div style="background: rgba(30, 41, 59, 0.6); padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(251, 191, 36, 0.3);">
                        <div style="font-size: 12.5px; font-weight: 800; color: #fbbf24; margin-bottom: 6px;">${item.name}</div>
                        <div style="font-size: 11px; color: #94a3b8; margin-bottom: 8px;">누적 발생: <strong style="color:#f8fafc;">${item.count}건</strong></div>
                        <div style="font-size: 11.5px; color: #cbd5e1; line-height: 1.6;">
                            • <strong>5D:</strong> ${fmtPeriod(item['5D'] || {})}<br>
                            • <strong>10D:</strong> ${fmtPeriod(item['10D'] || {})}<br>
                            • <strong>20D:</strong> ${fmtPeriod(item['20D'] || {})}
                        </div>
                    </div>
                `;
            });
            coreGrid.innerHTML = coreHtml;
        }

        // 3. STOCK vs ETF 자산군 비교
        const assetGrid = document.getElementById('ftAssetTypeGrid');
        if (assetGrid && data.asset_type_stats) {
            const stockSt = (data.asset_type_stats['STOCK'] && data.asset_type_stats['STOCK']['5D']) || {};
            const etfSt = (data.asset_type_stats['ETF'] && data.asset_type_stats['ETF']['5D']) || {};

            const fmtAsset = (st) => {
                const sc = st.sample_count || 0;
                if (sc === 0) return `5D 승률: <span style="color:#94a3b8;">표본 부족 (0개)</span>`;
                return `5D 승률: <strong>${st.win_rate || 0}%</strong> | 평균수익률: <strong>${st.avg_return >= 0 ? '+' : ''}${st.avg_return || 0}%</strong> (표본 ${sc}개)`;
            };

            assetGrid.innerHTML = `
                <div style="background: rgba(15, 23, 42, 0.6); padding: 12px; border-radius: 8px; border: 1px solid rgba(56, 189, 248, 0.2);">
                    <div style="font-size: 12px; font-weight: 800; color: #38bdf8; margin-bottom: 4px;">📈 개별주 (STOCK)</div>
                    <div style="font-size: 11.5px; color: #e2e8f0;">
                        ${fmtAsset(stockSt)}
                    </div>
                </div>
                <div style="background: rgba(15, 23, 42, 0.6); padding: 12px; border-radius: 8px; border: 1px solid rgba(168, 85, 247, 0.2);">
                    <div style="font-size: 12px; font-weight: 800; color: #a855f7; margin-bottom: 4px;">🧺 자산군 (ETF)</div>
                    <div style="font-size: 11.5px; color: #e2e8f0;">
                        ${fmtAsset(etfSt)}
                    </div>
                </div>
            `;
        }

        // 4. 이력 테이블
        const tbody = document.getElementById('ftRecentTableBody');
        if (tbody && data.recent_signals) {
            const thSelect = document.getElementById('ftSelectThHeader');
            if (thSelect) thSelect.style.display = ftDeleteMode ? 'table-cell' : 'none';

            if (data.recent_signals.length === 0) {
                tbody.innerHTML = `
                    <tr>
                        <td colspan="${ftDeleteMode ? 12 : 11}" style="padding: 16px; text-align: center; color: #64748b;">
                            저장된 Forward Test 신호가 없습니다. (+ 종목 추가 버튼으로 추적 종목을 등록해보세요)
                        </td>
                    </tr>
                `;
                return;
            }

            let rowsHtml = '';
            data.recent_signals.forEach(sig => {
                const formatRet = (status, retVal) => {
                    if (status !== 'COMPLETED' || retVal === null || retVal === undefined) {
                        return `<span style="color: #64748b; font-size: 11px;">⏳ 미완료</span>`;
                    }
                    const color = retVal > 0 ? '#34d399' : (retVal < 0 ? '#f87171' : '#cbd5e1');
                    return `<span style="color: ${color}; font-weight: 700;">${retVal >= 0 ? '+' : ''}${retVal.toFixed(2)}%</span>`;
                };

                const finalDec = sig.final_decision || 'HOLD';
                let finalDecBadge = finalDec;
                if (finalDec === 'BUY') finalDecBadge = `<span style="color:#34d399; font-weight:700;">BUY</span>`;
                else if (finalDec === 'AVERAGE') finalDecBadge = `<span style="color:#60a5fa; font-weight:700;">AVERAGE</span>`;
                else if (finalDec === 'TAKE_PROFIT') finalDecBadge = `<span style="color:#f472b6; font-weight:700;">TAKE_PROFIT</span>`;
                else if (finalDec === 'REDUCE') finalDecBadge = `<span style="color:#f87171; font-weight:700;">REDUCE</span>`;
                else if (finalDec === 'EXECUTION_BLOCKED') finalDecBadge = `<span style="color:#ef4444; font-weight:700;">거래정지</span>`;
                else finalDecBadge = `<span style="color:#94a3b8; font-weight:700;">HOLD</span>`;

                const curPriceStr = (sig.current_price !== null && sig.current_price !== undefined) ? (sig.current_price.toLocaleString() + '원') : '-';
                const ffcsStr = (sig.ffcs_score !== null && sig.ffcs_score !== undefined) ? (sig.ffcs_score + '점') : '-';
                const rsiStr = (sig.rsi !== null && sig.rsi !== undefined) ? sig.rsi : '-';

                const displayTdSelect = ftDeleteMode ? 'table-cell' : 'none';

                rowsHtml += `
                    <tr style="border-bottom: 1px solid rgba(255,255,255,0.05);">
                        <td class="ft-select-td" style="padding: 8px 10px; text-align: center; display: ${displayTdSelect};">
                            <input type="checkbox" class="ft-select-chk" value="${sig.id}" style="cursor: pointer;">
                        </td>
                        <td style="padding: 8px 10px; color: #94a3b8;">${sig.signal_date}</td>
                        <td style="padding: 8px 10px; font-weight: 700; color: #f97316;">${sig.name} <span style="font-size: 10.5px; color: #ea580c;">(${sig.ticker})</span></td>
                        <td style="padding: 8px 10px;"><span style="padding: 2px 6px; border-radius: 4px; font-size: 10.5px; background: rgba(255,255,255,0.08);">${sig.asset_type || 'STOCK'}</span></td>
                        <td style="padding: 8px 10px; font-weight: 700; color: #38bdf8;">${sig.price ? sig.price.toLocaleString() : '-'}원</td>
                        <td style="padding: 8px 10px; font-weight: 700; color: #e2e8f0;">${curPriceStr}</td>
                        <td style="padding: 8px 10px;">${finalDecBadge}</td>
                        <td style="padding: 8px 10px; color: #cbd5e1;">${ffcsStr}</td>
                        <td style="padding: 8px 10px; color: #cbd5e1;">${rsiStr}</td>
                        <td style="padding: 8px 10px;">${formatRet(sig.status_5d, sig.ret_5d)}</td>
                        <td style="padding: 8px 10px;">${formatRet(sig.status_10d, sig.ret_10d)}</td>
                        <td style="padding: 8px 10px;">${formatRet(sig.status_20d, sig.ret_20d)}</td>
                    </tr>
                `;
            });
            tbody.innerHTML = rowsHtml;
        }

        // 5. 🔬 재무 Shadow 검증 렌더링 (F8E-B)
        if (data.fundamental_shadow_stats) {
            renderFundamentalShadowSection(data.fundamental_shadow_stats, ftFCurrentHorizon);
        }

        // 6. 🛡️ DRM 독립 Forward Test 읽기 전용 렌더링 (기존 Forward Test에 영향 없도록 독립 비동기 호출)
        loadDrmForwardTestReadonly().catch(() => {});

    } catch (e) {
        console.error("Forward Test Dashboard Load Error:", e);
    }
}

async function loadDrmForwardTestReadonly() {
    const noticeEl = document.getElementById('ftDrmNoticeBanner');
    const contentEl = document.getElementById('ftDrmContentWrap');
    if (!noticeEl || !contentEl) return;

    try {
        const resp = await fetch('/api/forward-test/drm-readonly');
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const res = await resp.json();

        if (res.status !== 'success' || !res.data) {
            contentEl.style.display = 'none';
            noticeEl.style.display = 'block';
            noticeEl.innerHTML = `ℹ️ ${escapeHtml(res.message || 'DRM Forward Test 데이터가 없습니다.')}`;
            return;
        }

        noticeEl.style.display = 'none';
        contentEl.style.display = 'block';

        const { summary, latest_models, horizon_stats, recent_runs } = res.data;

        // KPI 카드
        const elDays = document.getElementById('ftDrmRecordedDays');
        const elDate = document.getElementById('ftDrmLatestDate');
        const elRecs = document.getElementById('ftDrmRecCounts');
        if (elDays) elDays.textContent = `${summary.recorded_days}일 (${summary.first_date} ~ ${summary.latest_date})`;
        if (elDate) elDate.textContent = `${summary.latest_date} · ${Number(summary.benchmark_close || 0).toFixed(2)}`;

        const mMap = {};
        (latest_models || []).forEach(m => { mMap[m.model_id] = m; });
        const v2aCnt = mMap['V2_A_REGIME_CAP20'] ? mMap['V2_A_REGIME_CAP20'].rec_count : 0;
        const v2ablCnt = mMap['V2_ABL_WEIGHTS_CAP20'] ? mMap['V2_ABL_WEIGHTS_CAP20'].rec_count : 0;
        if (elRecs) elRecs.textContent = `V2_A ${v2aCnt}종목 / V2_ABL ${v2ablCnt}종목`;

        // 1) 최신 모델별 스냅샷 표
        const modelLabels = {
            V2_A_REGIME_CAP20: '🛡️ DRM V2_A (상대백분위·20%상한)',
            V2_ABL_WEIGHTS_CAP20: '🛡️ DRM V2_ABL (신규배점·20%상한)',
            V1_GATE70_CAP20: '📐 DRM V1_GATE70 (비교군)',
            LOW_VOL_10: '📊 단순 저변동성 TOP10 (비교군)',
            SIMPLE_RS_10: '📈 단순 상대강도 TOP10 (비교군)',
            BENCHMARK_KS200: '🏛️ KOSPI200 지수 (기준선)',
        };
        const tbody = document.getElementById('ftDrmModelsBody');
        if (tbody) {
            tbody.innerHTML = (latest_models || []).map(m => {
                const isDrm = m.model_id.startsWith('V2_') || m.model_id.startsWith('V1_');
                const eqPct = (Number(m.planned_equity_weight || 0) * 100).toFixed(0);
                const cashPct = (Number(m.planned_cash_weight || 0) * 100).toFixed(0);
                const cntBadgeColor = m.rec_count > 0 ? '#34d399' : '#94a3b8';
                let detailCell = '';
                if (m.model_id === 'BENCHMARK_KS200') {
                    detailCell = '<span style="color:#94a3b8;">공식 지수 기준선 (KS200)</span>';
                } else if (m.rec_count === 0) {
                    detailCell = `<span style="color:#fbbf24; font-weight:600;">추천 없음 (현금 100%)</span> <span style="color:#64748b; font-size:11px;">${escapeHtml(m.no_rec_reason || '')}</span>`;
                } else {
                    const chips = (m.positions || []).map(p =>
                        `<span style="display:inline-block; margin:2px 4px 2px 0; padding:2px 7px; border-radius:5px; background:rgba(56,189,248,0.12); border:1px solid rgba(56,189,248,0.3); color:#e2e8f0; font-size:11px;"><strong>${escapeHtml(p.name)}</strong> <span style="color:#94a3b8;">${escapeHtml(p.ticker)}</span> · ${(Number(p.target_weight || 0) * 100).toFixed(0)}%</span>`
                    ).join('');
                    detailCell = chips;
                }
                return `
                    <tr style="border-bottom: 1px solid rgba(255,255,255,0.06); background: ${isDrm ? 'rgba(16,185,129,0.04)' : 'transparent'};">
                        <td style="padding: 9px 10px; font-weight: 700; color: ${isDrm ? '#34d399' : '#e2e8f0'}; white-space: nowrap;">${modelLabels[m.model_id] || escapeHtml(m.model_id)}</td>
                        <td style="padding: 9px 10px; color: #94a3b8; font-size: 11px; white-space: nowrap;">${escapeHtml(m.score_scope)}<br>${escapeHtml(m.weighting_policy)}</td>
                        <td style="padding: 9px 10px; text-align: center; font-weight: 800; color: ${cntBadgeColor};">${m.rec_count}</td>
                        <td style="padding: 9px 10px; text-align: center; color: #cbd5e1; white-space: nowrap;">${eqPct}% / ${cashPct}%</td>
                        <td style="padding: 9px 10px;">${detailCell}</td>
                    </tr>
                `;
            }).join('');
        }

        // 2) 추천 종목 상세 표 (종목이 있는 모델별 접기/펼치기)
        const posWrap = document.getElementById('ftDrmPositionsWrap');
        if (posWrap) {
            const modelsWithPos = (latest_models || []).filter(m => m.positions && m.positions.length > 0);
            if (modelsWithPos.length === 0) {
                posWrap.innerHTML = '';
            } else {
                posWrap.innerHTML = modelsWithPos.map(m => {
                    const isDrm = m.model_id.startsWith('V2_') || m.model_id.startsWith('V1_');
                    const rows = m.positions.map(p => {
                        const px = p.entry_ref_price != null ? Number(p.entry_ref_price).toLocaleString() + '원' : '-';
                        const p90 = p.price_score_90 != null ? Number(p.price_score_90).toFixed(1) : '-';
                        const f10 = p.flow_score_10 != null ? Number(p.flow_score_10).toFixed(1) : '미확보(NULL)';
                        const dcr = p.dcr != null ? `${Number(p.dcr).toFixed(1)}%` : '-';
                        const ucr = p.ucr != null ? `${Number(p.ucr).toFixed(1)}%` : '-';
                        const rs = (p.rs_60d != null && p.rs_125d != null) ? `${Number(p.rs_60d).toFixed(1)} / ${Number(p.rs_125d).toFixed(1)}` : '-';
                        return `
                            <tr style="border-bottom: 1px solid rgba(255,255,255,0.05);">
                                <td style="padding: 6px 8px; text-align:center; color:#94a3b8;">${p.rank}</td>
                                <td style="padding: 6px 8px; font-weight:700; color:#f8fafc;">${escapeHtml(p.name)} <span style="color:#94a3b8; font-weight:400;">(${escapeHtml(p.ticker)})</span></td>
                                <td style="padding: 6px 8px; text-align:right; color:#38bdf8; font-weight:700;">${(Number(p.target_weight || 0) * 100).toFixed(1)}%</td>
                                <td style="padding: 6px 8px; text-align:right; color:#e2e8f0;">${px}</td>
                                <td style="padding: 6px 8px; text-align:right; color:#34d399;">${p90}</td>
                                <td style="padding: 6px 8px; text-align:right; color:#94a3b8;">${f10}</td>
                                <td style="padding: 6px 8px; text-align:right; color:#cbd5e1;">${dcr} / ${ucr}</td>
                                <td style="padding: 6px 8px; text-align:right; color:#cbd5e1;">${rs}</td>
                                <td style="padding: 6px 8px; text-align:center; color:#93c5fd;">${escapeHtml(p.confidence_grade || '-')}</td>
                            </tr>
                        `;
                    }).join('');
                    return `
                        <details ${isDrm ? 'open' : ''} style="margin-bottom: 8px; background: rgba(30, 41, 59, 0.45); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 8px 12px;">
                            <summary style="font-size: 12px; font-weight: 700; color: ${isDrm ? '#34d399' : '#cbd5e1'}; cursor: pointer; user-select: none;">
                                📋 ${modelLabels[m.model_id] || escapeHtml(m.model_id)} 추천종목 상세 (${m.positions.length}종목)
                            </summary>
                            <div style="margin-top: 8px; overflow-x: auto;">
                                <table style="width: 100%; border-collapse: collapse; font-size: 11.5px;">
                                    <thead>
                                        <tr style="color:#94a3b8; border-bottom:1px solid rgba(255,255,255,0.1);">
                                            <th style="padding:6px 8px; text-align:center;">순위</th>
                                            <th style="padding:6px 8px; text-align:left;">종목명(코드)</th>
                                            <th style="padding:6px 8px; text-align:right;">진입비중</th>
                                            <th style="padding:6px 8px; text-align:right;">기준종가</th>
                                            <th style="padding:6px 8px; text-align:right;">가격(90)</th>
                                            <th style="padding:6px 8px; text-align:right;">수급(10)</th>
                                            <th style="padding:6px 8px; text-align:right;">DCR / UCR</th>
                                            <th style="padding:6px 8px; text-align:right;">RS 60/125d</th>
                                            <th style="padding:6px 8px; text-align:center;">신뢰도</th>
                                        </tr>
                                    </thead>
                                    <tbody>${rows}</tbody>
                                </table>
                            </div>
                        </details>
                    `;
                }).join('');
            }
        }

        // 3) 20·60·125거래일 성과 추적표
        const hBody = document.getElementById('ftDrmHorizonBody');
        if (hBody) {
            const fmtH = (d) => {
                if (!d || !d.count) return '<span style="color:#64748b;">대기 (표본 0건)</span>';
                const pStr = d.avg_port_excess_pct != null ? `${d.avg_port_excess_pct >= 0 ? '+' : ''}${d.avg_port_excess_pct.toFixed(2)}%p` : '-';
                const eStr = d.avg_eq_excess_pct != null ? `${d.avg_eq_excess_pct >= 0 ? '+' : ''}${d.avg_eq_excess_pct.toFixed(2)}%p` : '현금';
                const pCol = d.avg_port_excess_pct > 0 ? '#34d399' : (d.avg_port_excess_pct < 0 ? '#f87171' : '#cbd5e1');
                return `<span style="color:${pCol}; font-weight:700;">${pStr}</span> <span style="color:#94a3b8;">/ ${eStr} (n=${d.count})</span>`;
            };
            hBody.innerHTML = (horizon_stats || []).map(h => `
                <tr style="border-bottom: 1px solid rgba(255,255,255,0.06);">
                    <td style="padding: 7px 10px; font-weight: 700; color: #e2e8f0;">${modelLabels[h.model_id] || escapeHtml(h.model_id)}</td>
                    <td style="padding: 7px 10px;">${fmtH(h.d20)}</td>
                    <td style="padding: 7px 10px;">${fmtH(h.d60)}</td>
                    <td style="padding: 7px 10px;">${fmtH(h.d125)}</td>
                </tr>
            `).join('');
        }

        // 4) 최근 일별 기록 이력
        const histEl = document.getElementById('ftDrmHistoryContainer');
        if (histEl) {
            const hRows = (recent_runs || []).map(r => `
                <tr style="border-bottom: 1px solid rgba(255,255,255,0.05);">
                    <td style="padding: 6px 8px; color:#f8fafc; font-weight:600;">${escapeHtml(r.as_of_date)}</td>
                    <td style="padding: 6px 8px; text-align:right; color:#cbd5e1;">${Number(r.benchmark_close || 0).toFixed(2)}</td>
                    <td style="padding: 6px 8px; text-align:center; color:#34d399; font-weight:700;">${r.v2_a}</td>
                    <td style="padding: 6px 8px; text-align:center; color:#34d399;">${r.v2_abl}</td>
                    <td style="padding: 6px 8px; text-align:center; color:#94a3b8;">${r.v1_g70}</td>
                    <td style="padding: 6px 8px; text-align:center; color:#cbd5e1;">${r.low_vol}</td>
                    <td style="padding: 6px 8px; text-align:center; color:#cbd5e1;">${r.simple_rs}</td>
                    <td style="padding: 6px 8px; text-align:center; color:#93c5fd;">${escapeHtml(r.data_status)}</td>
                </tr>
            `).join('');
            histEl.innerHTML = `
                <table style="width: 100%; border-collapse: collapse; font-size: 11.5px;">
                    <thead>
                        <tr style="color:#94a3b8; border-bottom:1px solid rgba(255,255,255,0.1);">
                            <th style="padding:6px 8px; text-align:left;">기준일</th>
                            <th style="padding:6px 8px; text-align:right;">KS200</th>
                            <th style="padding:6px 8px; text-align:center;">V2_A</th>
                            <th style="padding:6px 8px; text-align:center;">V2_ABL</th>
                            <th style="padding:6px 8px; text-align:center;">V1_G70</th>
                            <th style="padding:6px 8px; text-align:center;">LOW_VOL</th>
                            <th style="padding:6px 8px; text-align:center;">SIMPLE_RS</th>
                            <th style="padding:6px 8px; text-align:center;">상태</th>
                        </tr>
                    </thead>
                    <tbody>${hRows}</tbody>
                </table>
            `;
        }
    } catch (e) {
        contentEl.style.display = 'none';
        noticeEl.style.display = 'block';
        noticeEl.innerHTML = 'ℹ️ DRM Forward Test 조회를 불러오지 못했습니다. (기존 Forward Test 기능에는 영향 없음)';
    }
}

let ftFCurrentHorizon = '5D';
let ftFShadowDataCache = null;

function ftSelectFHorizon(horizon) {
    ftFCurrentHorizon = horizon;
    const tabs = ['5D', '10D', '20D'];
    tabs.forEach(h => {
        const btn = document.getElementById(`ftFTab${h}`);
        if (!btn) return;
        if (h === horizon) {
            btn.style.background = '#0284c7';
            btn.style.color = '#ffffff';
            btn.style.borderColor = '#38bdf8';
        } else {
            btn.style.background = 'rgba(30, 41, 59, 0.8)';
            btn.style.color = '#94a3b8';
            btn.style.borderColor = 'rgba(255, 255, 255, 0.1)';
        }
    });
    if (ftFShadowDataCache) {
        renderFundamentalShadowSection(ftFShadowDataCache, ftFCurrentHorizon);
    }
}

function renderFundamentalShadowSection(fStats, horizon) {
    if (!fStats) return;
    ftFShadowDataCache = fStats;
    const meta = fStats.metadata || {};

    // 1. 상단 요약 KPI 카드
    const validCountEl = document.getElementById('ftFValidCount');
    const comp5DEl = document.getElementById('ftFCompleted5D');
    const comp10DEl = document.getElementById('ftFCompleted10D');
    const comp20DEl = document.getElementById('ftFCompleted20D');
    const statusBadgeEl = document.getElementById('ftFOverallStatusBadge');

    const validCnt = meta.valid_snapshot_count || 0;
    if (validCountEl) validCountEl.innerText = `${validCnt}건`;

    const comp = meta.completed_samples || {};
    if (comp5DEl) comp5DEl.innerText = `${comp['5D'] || 0}건`;
    if (comp10DEl) comp10DEl.innerText = `${comp['10D'] || 0}건`;
    if (comp20DEl) comp20DEl.innerText = `${comp['20D'] || 0}건`;

    if (statusBadgeEl) {
        if (fStats.status === 'AVAILABLE') {
            statusBadgeEl.innerHTML = `<span style="color:#34d399;">축적 완료</span>`;
        } else {
            statusBadgeEl.innerHTML = `<span style="color:#93c5fd;">축적 중</span>`;
        }
    }

    // 2. 품질/예외 안내 칩
    const noticeEl = document.getElementById('ftFQualityNotice');
    if (noticeEl) {
        const malformed = meta.malformed_snapshot_count || 0;
        const unsupported = meta.unsupported_schema_count || 0;
        if (malformed > 0 || unsupported > 0) {
            noticeEl.style.display = 'block';
            noticeEl.innerHTML = `ℹ️ 품질 안내: 비정상 스냅샷 ${malformed}건 / 미지원 스키마 ${unsupported}건이 분석에서 안전하게 제외되었습니다.`;
        } else {
            noticeEl.style.display = 'none';
        }
    }

    // 3. valid_snapshot_count < 5 대형 배너
    const bannerEl = document.getElementById('ftFAccumulatingBanner');
    const sampleTextEl = document.getElementById('ftFCurrentSampleText');
    if (bannerEl) {
        if (validCnt < 5) {
            bannerEl.style.display = 'block';
            if (sampleTextEl) {
                sampleTextEl.innerHTML = `
                    <div style="font-size: 14px; font-weight: 700; color: #f8fafc; margin-bottom: 4px;">
                        재무 Snapshot ${validCnt}건 축적 중
                    </div>
                    <div style="font-size: 12.5px; color: #94a3b8; font-weight: 600; line-height: 1.5;">
                        성과 완료 표본: D+5 ${comp['5D'] || 0}건 · D+10 ${comp['10D'] || 0}건 · D+20 ${comp['20D'] || 0}건<br>
                        <span style="color: #fbbf24; font-size: 11.5px; font-weight: 700;">아직 성과 판단 불가</span>
                    </div>
                `;
            }
        } else {
            bannerEl.style.display = 'none';
        }
    }

    // 4. 재무 Shadow 6대 기본 그룹 카드
    const groupContainer = document.getElementById('ftFGroupCardContainer');
    if (groupContainer && fStats.by_group) {
        const bg = fStats.by_group;

        const formatMetricRow = (label, st) => {
            const sc = (st && st.sample_count) || 0;
            if (!st || sc === 0) {
                return `
                    <div style="display:flex; justify-content:space-between; align-items:center; padding: 4px 0; border-bottom: 1px dashed rgba(255,255,255,0.05); font-size: 11.5px;">
                        <span style="color:#cbd5e1; font-weight:600;">${label}</span>
                        <span style="color:#64748b; font-size:11px;">표본 부족 (0건)</span>
                    </div>
                `;
            }

            const ret = st.average_return !== null && st.average_return !== undefined ? st.average_return : 0;
            const retColor = ret > 0 ? '#34d399' : (ret < 0 ? '#f87171' : '#cbd5e1');
            const posRatio = st.positive_return_ratio !== null && st.positive_return_ratio !== undefined ? `${st.positive_return_ratio.toFixed(1)}%` : '-';
            const med = st.median_return !== null && st.median_return !== undefined ? `${st.median_return >= 0 ? '+' : ''}${st.median_return.toFixed(2)}%` : '-';
            const gain = st.average_max_gain !== null && st.average_max_gain !== undefined ? `+${st.average_max_gain.toFixed(2)}%` : '-';
            const dd = st.average_max_drawdown !== null && st.average_max_drawdown !== undefined ? `${st.average_max_drawdown.toFixed(2)}%` : '-';

            return `
                <div style="padding: 5px 0; border-bottom: 1px dashed rgba(255,255,255,0.06); font-size: 11.5px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 2px;">
                        <span style="color:#e2e8f0; font-weight:700;">${label}</span>
                        <span style="color:${retColor}; font-weight:700;">${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; color:#94a3b8; font-size:10.5px;">
                        <span>표본 ${sc}건 (양수 ${posRatio})</span>
                        <span>중앙값: ${med}</span>
                    </div>
                    ${(st.average_max_gain !== null || st.average_max_drawdown !== null) ? `
                    <div style="display:flex; justify-content:space-between; color:#64748b; font-size:10px; margin-top:2px;">
                        <span>최대상승: ${gain}</span>
                        <span>최대낙폭: ${dd}</span>
                    </div>` : ''}
                </div>
            `;
        };

        // 1) 흑자 / 영업적자 (Earnings)
        const earnProf = (bg.earnings && bg.earnings['PROFITABLE'] && bg.earnings['PROFITABLE'][horizon]) || {};
        const earnLoss = (bg.earnings && bg.earnings['OPERATING_LOSS'] && bg.earnings['OPERATING_LOSS'][horizon]) || {};
        const earnNetLoss = (bg.earnings && bg.earnings['NET_LOSS'] && bg.earnings['NET_LOSS'][horizon]) || {};

        // 2) ROE 개선 / 악화 (ROE Direction)
        const roeImp = (bg.roe_direction && bg.roe_direction['IMPROVING'] && bg.roe_direction['IMPROVING'][horizon]) || {};
        const roeDec = (bg.roe_direction && bg.roe_direction['DECLINING'] && bg.roe_direction['DECLINING'][horizon]) || {};
        const roeFlat = (bg.roe_direction && bg.roe_direction['FLAT'] && bg.roe_direction['FLAT'][horizon]) || {};

        // 3) PER 자사과거 중앙값 아래 / 위
        const perBelow = (bg.per_history && bg.per_history['BELOW_PRIOR_MEDIAN'] && bg.per_history['BELOW_PRIOR_MEDIAN'][horizon]) || {};
        const perAbove = (bg.per_history && bg.per_history['ABOVE_PRIOR_MEDIAN'] && bg.per_history['ABOVE_PRIOR_MEDIAN'][horizon]) || {};

        // 4) PBR 자사과거 중앙값 아래 / 위
        const pbrBelow = (bg.pbr_history && bg.pbr_history['BELOW_PRIOR_MEDIAN'] && bg.pbr_history['BELOW_PRIOR_MEDIAN'][horizon]) || {};
        const pbrAbove = (bg.pbr_history && bg.pbr_history['ABOVE_PRIOR_MEDIAN'] && bg.pbr_history['ABOVE_PRIOR_MEDIAN'][horizon]) || {};

        // 5) 영업이익 성장
        const opInc = (bg.operating_profit_growth && bg.operating_profit_growth['COMPARABLE + INCREASE'] && bg.operating_profit_growth['COMPARABLE + INCREASE'][horizon]) || {};
        const opDec = (bg.operating_profit_growth && bg.operating_profit_growth['COMPARABLE + DECREASE'] && bg.operating_profit_growth['COMPARABLE + DECREASE'][horizon]) || {};
        const opTurn = (bg.operating_profit_growth && bg.operating_profit_growth['TURNAROUND'] && bg.operating_profit_growth['TURNAROUND'][horizon]) || {};

        // 6) Quality Shadow Score 상관계수
        const qStat = (bg.quality_shadow && bg.quality_shadow[horizon]) || {};
        const qSc = qStat.sample_count || 0;
        let qHtml = '';
        if (qSc === 0) {
            qHtml = `<div style="color:#64748b; font-size:11.5px; padding: 6px 0;">표본 부족 (0건)</div>`;
        } else {
            const corr = qStat.spearman_correlation !== null && qStat.spearman_correlation !== undefined ? qStat.spearman_correlation.toFixed(4) : '-';
            const avgRet = qStat.average_return !== null && qStat.average_return !== undefined ? `${qStat.average_return >= 0 ? '+' : ''}${qStat.average_return.toFixed(2)}%` : '-';
            const avgScore = qStat.average !== null && qStat.average !== undefined ? qStat.average.toFixed(1) : '-';
            qHtml = `
                <div style="font-size: 11.5px; line-height: 1.6; color: #cbd5e1;">
                    <div style="display:flex; justify-content:space-between;">
                        <span>표본 수:</span> <strong>${qSc}건</strong>
                    </div>
                    <div style="display:flex; justify-content:space-between;">
                        <span>평균 재무품질 점수:</span> <strong style="color:#38bdf8;">${avgScore}점</strong>
                    </div>
                    <div style="display:flex; justify-content:space-between;">
                        <span>수익률 순위 상관계수(ρ):</span> <strong style="color:#fbbf24;">${corr}</strong>
                    </div>
                    <div style="display:flex; justify-content:space-between;">
                        <span>평균 수익률:</span> <strong>${avgRet}</strong>
                    </div>
                </div>
            `;
        }

        groupContainer.innerHTML = `
            <!-- 1. 흑자 / 영업적자 -->
            <div style="background: rgba(30, 41, 59, 0.6); padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.06);">
                <div style="font-size: 12.5px; font-weight: 800; color: #38bdf8; margin-bottom: 8px;">
                    ① 실적 상태 (흑자 vs 적자) [${horizon}]
                </div>
                ${formatMetricRow("흑자 기업 (PROFITABLE)", earnProf)}
                ${formatMetricRow("영업손실 기업 (OPERATING_LOSS)", earnLoss)}
                ${formatMetricRow("당기순손실 기업 (NET_LOSS)", earnNetLoss)}
            </div>

            <!-- 2. ROE 추세 -->
            <div style="background: rgba(30, 41, 59, 0.6); padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.06);">
                <div style="font-size: 12.5px; font-weight: 800; color: #34d399; margin-bottom: 8px;">
                    ② ROE 방향성 (개선 vs 악화) [${horizon}]
                </div>
                ${formatMetricRow("ROE 전년대비 개선 (IMPROVING)", roeImp)}
                ${formatMetricRow("ROE 전년대비 악화 (DECLINING)", roeDec)}
                ${formatMetricRow("ROE 전년대비 유지 (FLAT)", roeFlat)}
            </div>

            <!-- 3. PER 자사과거 중앙값 -->
            <div style="background: rgba(30, 41, 59, 0.6); padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.06);">
                <div style="font-size: 12.5px; font-weight: 800; color: #fbbf24; margin-bottom: 8px;">
                    ③ PER 과거 위치 (자사 중앙값 대비) [${horizon}]
                </div>
                ${formatMetricRow("과거 중앙값 아래 (BELOW)", perBelow)}
                ${formatMetricRow("과거 중앙값 위 (ABOVE)", perAbove)}
            </div>

            <!-- 4. PBR 자사과거 중앙값 -->
            <div style="background: rgba(30, 41, 59, 0.6); padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.06);">
                <div style="font-size: 12.5px; font-weight: 800; color: #a78bfa; margin-bottom: 8px;">
                    ④ PBR 과거 위치 (자사 중앙값 대비) [${horizon}]
                </div>
                ${formatMetricRow("과거 중앙값 아래 (BELOW)", pbrBelow)}
                ${formatMetricRow("과거 중앙값 위 (ABOVE)", pbrAbove)}
            </div>

            <!-- 5. 영업이익 성장 -->
            <div style="background: rgba(30, 41, 59, 0.6); padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.06);">
                <div style="font-size: 12.5px; font-weight: 800; color: #f472b6; margin-bottom: 8px;">
                    ⑤ 영업이익 성장률 추세 [${horizon}]
                </div>
                ${formatMetricRow("영업이익 증가 (INCREASE)", opInc)}
                ${formatMetricRow("영업이익 감소 (DECREASE)", opDec)}
                ${formatMetricRow("영업이익 흑자전환 (TURNAROUND)", opTurn)}
            </div>

            <!-- 6. Quality Shadow Score 상관계수 -->
            <div style="background: rgba(30, 41, 59, 0.6); padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.06);">
                <div style="font-size: 12.5px; font-weight: 800; color: #60a5fa; margin-bottom: 8px;">
                    ⑥ 재무품질 점수 &amp; 성과 상관계수 [${horizon}]
                </div>
                ${qHtml}
            </div>
        `;
    }

    // 5. Action 교차분석 접기 (Accordion / details 내부 렌더링)
    const crossContainer = document.getElementById('ftFCrossAnalysisContainer');
    if (crossContainer && fStats.cross_analysis) {
        const ca = fStats.cross_analysis;
        const actions = ["BUY", "AVERAGE", "HOLD", "TAKE_PROFIT", "REDUCE"];
        let crossHtml = '<div style="display: flex; flex-direction: column; gap: 10px;">';

        actions.forEach(act => {
            const actData = ca[act] || {};
            const earnProf = (actData.earnings && actData.earnings['PROFITABLE'] && actData.earnings['PROFITABLE'][horizon]) || {};
            const earnLoss = (actData.earnings && actData.earnings['OPERATING_LOSS'] && actData.earnings['OPERATING_LOSS'][horizon]) || {};
            const roeImp = (actData.roe_direction && actData.roe_direction['IMPROVING'] && actData.roe_direction['IMPROVING'][horizon]) || {};
            const roeDec = (actData.roe_direction && actData.roe_direction['DECLINING'] && actData.roe_direction['DECLINING'][horizon]) || {};
            const perBel = (actData.per_history && actData.per_history['BELOW_PRIOR_MEDIAN'] && actData.per_history['BELOW_PRIOR_MEDIAN'][horizon]) || {};
            const perAbv = (actData.per_history && actData.per_history['ABOVE_PRIOR_MEDIAN'] && actData.per_history['ABOVE_PRIOR_MEDIAN'][horizon]) || {};

            const fmtMini = (st) => {
                const sc = (st && st.sample_count) || 0;
                if (sc === 0) return '<span style="color:#64748b;">0건</span>';
                const r = st.average_return !== null ? `${st.average_return >= 0 ? '+' : ''}${st.average_return.toFixed(2)}%` : '-';
                return `<strong style="color:${st.average_return > 0 ? '#34d399' : '#f87171'};">${r}</strong> (표본 ${sc}건)`;
            };

            crossHtml += `
                <div style="background: rgba(15, 23, 42, 0.6); padding: 10px 12px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.05); font-size: 11.5px;">
                    <div style="font-weight: 800; color: #f8fafc; margin-bottom: 6px;">
                        📌 [TODAY ACTION: <span style="color:#38bdf8;">${act}</span>] 성과 관찰 (${horizon})
                    </div>
                    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 6px; color: #cbd5e1;">
                        <div>• 흑자기업: ${fmtMini(earnProf)} vs 적자: ${fmtMini(earnLoss)}</div>
                        <div>• ROE 개선: ${fmtMini(roeImp)} vs 악화: ${fmtMini(roeDec)}</div>
                        <div>• PER 중앙값 이하: ${fmtMini(perBel)} vs 이상: ${fmtMini(perAbv)}</div>
                    </div>
                </div>
            `;
        });

        crossHtml += '</div>';
        crossContainer.innerHTML = crossHtml;
    }
}

async function triggerForwardTestEvaluation() {
    if (isForwardEvaluationRunning) {
        alert("이미 성과 추적이 진행 중입니다. 잠시만 기다려주세요.");
        return;
    }
    isForwardEvaluationRunning = true;
    try {
        const resp = await fetch('/api/forward-test/evaluate', { method: 'POST' });
        if (!resp.ok) return;
        const resData = await resp.json();
        alert(`🚀 미래 성과 추적이 완료되었습니다. (업데이트: ${resData.result ? resData.result.updated_count : 0}건)`);
        loadForwardTestDashboard();
    } catch (e) {
        console.error(e);
    } finally {
        isForwardEvaluationRunning = false;
    }
}

// =========================================================
// 🔍 7차-5 Forward Test 종목 검색 & 추적 등록 UI 로직
// =========================================================

// 현재 선택된 종목 정보 (검색 후 분석 결과 저장)
let ftCurrentStock = null;
let ftSearchDebounceTimer = null;

/**
 * 🧪 Forward Test 선택 종목 카드 닫기 및 초기화 (UX 개선)
 * - 현재 선택된 종목 상태(ftCurrentStock)만 리셋
 * - 선택 종목 카드(ftAnalysisPanel) 숨김 및 초기상태 복귀
 * - 검색 입력창(ftSearchInput) 및 등록 안내메시지(ftRegisterMsg) 초기화
 * - 이미 등록된 forward_test_signals 기록은 절대 삭제하지 않음 (DB 영향 0)
 * - 추적 이력 목록 및 성과(D+5/10/20) 결과 유지 (API DELETE 호출 금지)
 * - 같은 종목 재선택 가능
 */
function ftClearSelectedStock(e) {
    if (e) {
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        if (typeof e.preventDefault === 'function') e.preventDefault();
    }

    // 1. 현재 선택 종목 상태 clear (DB/API 호출 없음)
    ftCurrentStock = null;

    // 2. 검색 입력창 및 드롭다운 초기화
    const input = document.getElementById('ftSearchInput');
    if (input) input.value = '';
    const dropdown = document.getElementById('ftSearchDropdown');
    if (dropdown) dropdown.style.display = 'none';

    // 3. 분석 결과 카드 숨김 및 로딩/메시지 초기화
    const panel = document.getElementById('ftAnalysisPanel');
    if (panel) panel.style.display = 'none';

    const loading = document.getElementById('ftAnalysisLoading');
    if (loading) loading.style.display = 'none';

    const msg = document.getElementById('ftRegisterMsg');
    if (msg) {
        msg.style.display = 'none';
        msg.innerHTML = '';
    }

    // 4. 분석 패널 내부 텍스트 초기화 (재선택 시 이전 잔존 방지)
    const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.innerHTML = val; };
    setEl('ftAnalysisName', '');
    setEl('ftAnalysisTicker', '');
    setEl('ftAnalysisAssetType', '');
    setEl('ftAnalysisPrice', '');
    setEl('ftAnalysisAction', '');
    setEl('ftAnalysisFCS', '');
    setEl('ftAnalysisRSI', '');
    setEl('ftAnalysisSmart', '');
    setEl('ftAnalysisMA', '');
    setEl('ftAnalysisTiming', '');
}
window.ftClearSelectedStock = ftClearSelectedStock;

/**
 * 검색 인풋 디바운스 처리 — 기존 /api/stock/search API 재사용
 */
function ftOnSearchInput(query) {
    clearTimeout(ftSearchDebounceTimer);
    const dropdown = document.getElementById('ftSearchDropdown');
    if (!query || query.trim().length < 1) {
        if (dropdown) dropdown.style.display = 'none';
        return;
    }
    ftSearchDebounceTimer = setTimeout(() => ftSearchStock(query.trim()), 280);
}

async function ftSearchStock(query) {
    const dropdown = document.getElementById('ftSearchDropdown');
    if (!dropdown) return;
    try {
        const resp = await fetch(`/api/stock/search?query=${encodeURIComponent(query)}&asset_type=ALL`);
        const data = await resp.json();
        const candidates = (data.candidates || []).slice(0, 10);
        if (candidates.length === 0) {
            dropdown.innerHTML = `<div style="padding:10px 14px; color:#64748b; font-size:12px;">검색 결과가 없습니다.</div>`;
            dropdown.style.display = 'block';
            return;
        }
        dropdown.innerHTML = candidates.map(c => {
            const typeColor = c.asset_type === 'ETF' ? '#a78bfa' : '#34d399';
            const safeName = (c.name || c.ticker || '').replace(/'/g, "\\'");
            const safeTicker = (c.ticker || '').replace(/'/g, "\\'");
            const safeType = (c.asset_type || 'STOCK').replace(/'/g, "\\'");
            return `<div
                onclick="ftSelectStock('${safeTicker}','${safeName}','${safeType}')"
                style="padding:9px 14px; cursor:pointer; border-bottom:1px solid rgba(255,255,255,0.05); display:flex; justify-content:space-between; align-items:center; font-size:12.5px;"
                onmouseover="this.style.background='rgba(56,189,248,0.1)'"
                onmouseout="this.style.background='transparent'"
            >
                <span style="color:#f8fafc; font-weight:700;">${c.name || c.ticker}</span>
                <span style="color:#64748b; font-size:11px; margin-left:8px;">${c.ticker}</span>
                <span style="color:${typeColor}; font-size:10.5px; padding:1px 6px; border-radius:4px; background:rgba(255,255,255,0.06); margin-left:6px;">${c.asset_type || 'STOCK'}</span>
            </div>`;
        }).join('');
        dropdown.style.display = 'block';
    } catch (e) {
        console.error('FT 검색 오류:', e);
        if (dropdown) dropdown.style.display = 'none';
    }
}

function ftCloseDropdown() {
    const dropdown = document.getElementById('ftSearchDropdown');
    if (dropdown) dropdown.style.display = 'none';
}

/**
 * 자동완성에서 종목 선택 후 /api/decision/analyze 호출하여 분석 결과 조회
 * 기존 의사결정 분석 엔진을 그대로 사용 (새로 만들 필요 없음)
 */
async function ftSelectStock(ticker, name, assetType) {
    ftCloseDropdown();
    const input = document.getElementById('ftSearchInput');
    if (input) input.value = `${name} (${ticker})`;

    const panel = document.getElementById('ftAnalysisPanel');
    const loading = document.getElementById('ftAnalysisLoading');
    const msg = document.getElementById('ftRegisterMsg');
    if (panel) panel.style.display = 'none';
    if (loading) loading.style.display = 'block';
    if (msg) msg.style.display = 'none';
    ftCurrentStock = null;

    try {
        const resp = await fetch(`/api/decision/analyze?ticker=${encodeURIComponent(ticker)}&return_rate=0`);
        if (loading) loading.style.display = 'none';

        if (!resp.ok) {
            alert(`분석 데이터를 불러오지 못했습니다. (${resp.status})`);
            return;
        }
        const res = await resp.json();
        if (res.status !== 'success' || !res.data) {
            alert('분석 결과를 가져올 수 없습니다. 종목코드를 확인해 주세요.');
            return;
        }

        const dec = res.data.decision || {};
        const flow = res.data.flow_analysis || {};
        const tech = res.data.technical_analysis || {};
        const timing = res.data.timing_analysis || {};
        const cross = res.cross_analysis || {};
        const smart = res.data.smart_analysis || res.data.smart_score || res.smart || {};

        const latestPrice = tech.latest_close || 0;
        const finalDec = dec.decision || 'HOLD';
        const origDec = dec.original_decision || finalDec;

        ftCurrentStock = {
            ticker: res.ticker || ticker,
            name: res.name || name,
            assetType: assetType,
            price: latestPrice,
            analysisData: {
                decision: dec,
                flow_analysis: flow,
                technical_analysis: tech,
                timing_analysis: timing,
                cross_analysis: cross
            }
        };

        const decColor = (finalDec === 'BUY' || finalDec === 'AVERAGE') ? '#34d399'
            : finalDec === 'REDUCE' ? '#f87171' : '#fbbf24';

        const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.innerHTML = val; };

        setEl('ftAnalysisName', res.name || name);
        setEl('ftAnalysisTicker', `(${res.ticker || ticker})`);
        setEl('ftAnalysisAssetType', assetType);
        setEl('ftAnalysisPrice', latestPrice ? `${latestPrice.toLocaleString()}원` : '-');
        setEl('ftAnalysisAction',
            origDec !== finalDec
                ? `${origDec} ➔ <span style="color:${decColor}">${finalDec}</span>`
                : `<span style="color:${decColor}">${finalDec}</span>`
        );
        const fcs = typeof flow.fcs_score !== 'undefined' ? Number(flow.fcs_score).toFixed(1) : '-';
        const ffcs = typeof flow.ffcs_score !== 'undefined' ? Number(flow.ffcs_score).toFixed(1) : '-';
        setEl('ftAnalysisFCS', `FCS: ${fcs} / FFCS: ${ffcs}`);

        const rsi = tech.rsi != null ? Number(tech.rsi).toFixed(1) : '-';
        const rmi = tech.rmi != null ? Number(tech.rmi).toFixed(1) : '미확인';
        setEl('ftAnalysisRSI', `RSI: ${rsi} / RMI: ${rmi}`);

        const smartScore = (smart && typeof smart.score !== 'undefined') ? smart.score : '-';
        const smartGrade = (smart && smart.signal_grade) ? smart.signal_grade : '';
        setEl('ftAnalysisSmart', `${smartScore !== '-' ? smartScore + '점' : '-'} ${smartGrade}`);

        const ma60v = tech.ma60 ? Number(tech.ma60).toLocaleString() : '-';
        const ma120v = tech.ma120 ? Number(tech.ma120).toLocaleString() : '-';
        const isMaDown = dec.trend_filter && dec.trend_filter.active;
        setEl('ftAnalysisMA',
            `MA60: ${ma60v} / MA120: ${ma120v}` +
            (isMaDown ? ' <span style="color:#f87171;font-size:10px;">⚠ 역배열</span>' : '')
        );
        const timingSignal = (timing && (timing.timing_signal || timing.badge_class)) ? (timing.timing_signal || timing.badge_class) : '-';
        const crossStatus = (cross && cross.status_label) ? cross.status_label : '-';
        setEl('ftAnalysisTiming', `${timingSignal} / ${crossStatus}`);

        if (panel) panel.style.display = 'block';

    } catch (e) {
        if (loading) loading.style.display = 'none';
        console.error('FT 분석 오류:', e);
        alert('분석 중 오류가 발생했습니다.');
    }
}

/**
 * ⭐ Forward Test 추적 등록
 * 기존 /api/forward-test/record API 재사용
 * 중복 등록은 UNIQUE(ticker, signal_date) DB 제약으로 백엔드에서 방지
 */
async function ftRegisterTracking() {
    if (!ftCurrentStock) {
        alert('먼저 종목을 검색하고 선택해 주세요.');
        return;
    }

    const btn = document.getElementById('ftRegisterBtn');
    const msg = document.getElementById('ftRegisterMsg');

    if (btn) { btn.disabled = true; btn.style.opacity = '0.5'; }
    if (msg) msg.style.display = 'none';

    try {
        const payload = {
            ticker: ftCurrentStock.ticker,
            name: ftCurrentStock.name,
            asset_type: ftCurrentStock.assetType,
            price: ftCurrentStock.price,
            analysis_data: ftCurrentStock.analysisData
        };

        const resp = await fetch('/api/forward-test/record', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const result = await resp.json();

        if (msg) {
            msg.style.display = 'block';
            if (result.recorded) {
                msg.style.color = '#34d399';
                msg.innerHTML = `✅ <strong>${ftCurrentStock.name}</strong> 추적이 등록되었습니다! 5D/10D/20D 수익률을 자동 추적합니다.`;
            } else {
                msg.style.color = '#fbbf24';
                msg.innerHTML = `⚠️ 오늘 이미 등록된 종목입니다. (동일 종목 동일 날짜 중복 방지)`;
            }
        }

        // 추적 목록 즉시 갱신
        await loadForwardTestDashboard();

    } catch (e) {
        console.error('FT 추적 등록 오류:', e);
        if (msg) {
            msg.style.display = 'block';
            msg.style.color = '#f87171';
            msg.innerHTML = '❌ 등록 중 오류가 발생했습니다.';
        }
    } finally {
        if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
    }
}

// 드롭다운 외부 클릭 시 닫기
document.addEventListener('click', function (e) {
    const input = document.getElementById('ftSearchInput');
    const dropdown = document.getElementById('ftSearchDropdown');
    if (dropdown && input && !input.contains(e.target) && !dropdown.contains(e.target)) {
        dropdown.style.display = 'none';
    }
});

window.ftOnSearchInput = ftOnSearchInput;
window.ftSelectStock = ftSelectStock;
window.ftCloseDropdown = ftCloseDropdown;
window.ftClearSelectedStock = ftClearSelectedStock;
window.ftRegisterTracking = ftRegisterTracking;
window.loadForwardTestDashboard = loadForwardTestDashboard;
window.triggerForwardTestEvaluation = triggerForwardTestEvaluation;

// =========================================================
// 🗑️ Forward Test 종목 추가 & 선택 삭제 컨트롤 함수
// =========================================================
let ftDeleteMode = false;

/**
 * 1. [➕ 종목 추가] 버튼 클릭 시 검색창으로 스크롤 및 포커스
 */
function ftFocusSearchInput() {
    const input = document.getElementById('ftSearchInput');
    const panel = document.getElementById('ftSearchPanel');
    if (panel) {
        panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
        panel.style.border = '1px solid #f97316';
        panel.style.boxShadow = '0 0 12px rgba(249, 115, 22, 0.4)';
        setTimeout(() => {
            panel.style.border = '1px solid rgba(56,189,248,0.2)';
            panel.style.boxShadow = 'none';
        }, 2500);
    }
    if (input) {
        input.focus();
    }
}
window.ftFocusSearchInput = ftFocusSearchInput;

/**
 * 2. [🗑️ 종목 삭제] 선택 모드 토글 (forceState 지정 가능)
 */
function ftToggleDeleteMode(forceState) {
    if (typeof forceState === 'boolean') {
        ftDeleteMode = forceState;
    } else {
        ftDeleteMode = !ftDeleteMode;
    }
    
    const thSelect = document.getElementById('ftSelectThHeader');
    const btnGroup = document.getElementById('ftHeaderBtnGroup');
    
    if (ftDeleteMode) {
        if (thSelect) thSelect.style.display = 'table-cell';
        if (btnGroup) {
            btnGroup.innerHTML = `
                <button class="btn btn-sm" onclick="ftConfirmDeleteSelected()" style="background: #ef4444; color: #ffffff; font-weight: 700; border: none; padding: 6px 14px; border-radius: 6px; cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 4px; box-shadow: 0 2px 6px rgba(239, 68, 68, 0.4);">
                    🚨 선택 항목 삭제
                </button>
                <button class="btn btn-sm" onclick="ftToggleDeleteMode(false)" style="background: rgba(148, 163, 184, 0.2); border: 1px solid rgba(255,255,255,0.2); color: #cbd5e1; font-weight: 700; padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 12px;">
                    취소
                </button>
            `;
        }
    } else {
        if (thSelect) thSelect.style.display = 'none';
        if (btnGroup) {
            btnGroup.innerHTML = `
                <button class="btn btn-sm" onclick="ftFocusSearchInput()" style="background: linear-gradient(135deg, #f97316 0%, #ea580c 100%); color: #ffffff; font-weight: 700; border: none; padding: 6px 14px; border-radius: 6px; cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 4px; box-shadow: 0 2px 6px rgba(249, 115, 22, 0.3);">
                    ➕ 종목 추가
                </button>
                <button id="ftToggleDeleteBtn" class="btn btn-sm" onclick="ftToggleDeleteMode(true)" style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.4); color: #f87171; font-weight: 700; padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 4px;">
                    🗑️ 종목 삭제
                </button>
            `;
        }
    }
    
    // 테이블 내 전체 체크박스 셀 display 토글
    const selectTds = document.querySelectorAll('.ft-select-td');
    selectTds.forEach(td => {
        td.style.display = ftDeleteMode ? 'table-cell' : 'none';
    });
}
window.ftToggleDeleteMode = ftToggleDeleteMode;

/**
 * 3. 전체 선택 체크박스 동작
 */
function ftToggleSelectAll(masterChk) {
    const chks = document.querySelectorAll('.ft-select-chk');
    chks.forEach(chk => {
        chk.checked = masterChk.checked;
    });
}
window.ftToggleSelectAll = ftToggleSelectAll;

/**
 * 4. 선택된 종목 스냅샷 일괄 삭제 실행 후 본래 메뉴 상태로 복구
 */
async function ftConfirmDeleteSelected() {
    const checkedNodes = document.querySelectorAll('.ft-select-chk:checked');
    if (checkedNodes.length === 0) {
        alert('삭제할 종목 항목을 체크박스로 선택해 주세요.');
        return;
    }
    
    if (!confirm(`선택한 ${checkedNodes.length}개의 종목 스냅샷 이력을 정말 삭제하시겠습니까?`)) return;
    
    let successCount = 0;
    for (const chk of checkedNodes) {
        const id = chk.value;
        try {
            const resp = await fetch(`/api/forward-test/record/${id}`, { method: 'DELETE' });
            if (resp.ok) successCount++;
        } catch (e) {
            console.error(`ID ${id} 삭제 실패:`, e);
        }
    }
    
    alert(`${successCount}개 항목이 성공적으로 삭제되었습니다.`);
    ftToggleDeleteMode(false); // 삭제 완료 후 본래 메뉴로 즉시 복구!
    await loadForwardTestDashboard();
}
window.ftConfirmDeleteSelected = ftConfirmDeleteSelected;

async function ftDeleteSignal(signalId) {
    if (!confirm('이 종목을 삭제하시겠습니까?')) return;
    try {
        const resp = await fetch(`/api/forward-test/record/${signalId}`, { method: 'DELETE' });
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            alert('삭제 실패: ' + (err.detail || resp.status));
            return;
        }
        await loadForwardTestDashboard();
    } catch (e) {
        console.error('FT 삭제 오류:', e);
        alert('삭제 중 오류가 발생했습니다.');
    }
}
window.ftDeleteSignal = ftDeleteSignal;

// ─────────────────────────────────────────────────────────────
// 🎯 AI 전체시장 종목/ETF 추천 기능 (Phase 5-B Backend API 연결)
// ─────────────────────────────────────────────────────────────

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function selectRecQuickPrompt(promptText) {
    const txtArea = document.getElementById('recQuestionText');
    if (txtArea) {
        txtArea.value = promptText;
        txtArea.focus();
    }
}
window.selectRecQuickPrompt = selectRecQuickPrompt;

function getRecGradeBadge(grade) {
    const map = {
        'STRONG_CANDIDATE': { label: '강한 후보', color: '#10b981', bg: 'rgba(16, 185, 129, 0.15)' },
        'CANDIDATE': { label: '후보', color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.15)' },
        'WATCH': { label: '관찰', color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.15)' },
        'EXCLUDE': { label: '제외', color: '#ef4444', bg: 'rgba(239, 68, 68, 0.15)' }
    };
    const item = map[grade] || { label: grade || '관찰', color: '#94a3b8', bg: 'rgba(148, 163, 184, 0.15)' };
    return `<span style="padding: 3px 8px; font-size: 11.5px; font-weight: 800; border-radius: 6px; color: ${item.color}; background: ${item.bg}; border: 1px solid ${item.color}40;">${item.label}</span>`;
}

function getRecConfidenceBadge(conf) {
    const map = {
        'HIGH': { label: '높음', color: '#10b981' },
        'MEDIUM': { label: '보통', color: '#38bdf8' },
        'LOW': { label: '낮음', color: '#94a3b8' }
    };
    const item = map[conf] || { label: '보통', color: '#38bdf8' };
    return `<span style="font-size: 11.5px; color: ${item.color}; font-weight: 700;">신뢰도: ${item.label}</span>`;
}

function getRecIntentLabel(intent) {
    const map = {
        'STOCK_SHORT_RECOMMEND': '⚡ 단기 종목 추천',
        'STOCK_MID_RECOMMEND': '🧺 중기 종목 추천',
        'ETF_SHORT_RECOMMEND': '⚡ 단기 ETF 추천',
        'ETF_MID_RECOMMEND': '🧺 중기 ETF 추천',
        'FLOW_JOINT_BUY': '🔥 외국인·기관 쌍끌이',
        'FLOW_IMPROVING': '📈 최근 수급 개선',
        'TREND_NOT_OVERHEATED': '🛡️ 비과열 상승추세',
        'PULLBACK_CANDIDATE': '🎯 눌림목 후보',
        'PORTFOLIO_SHORT_RANK': '📱 보유종목 단기 유망순',
        'NORMAL_RECOMMENDATION_UNKNOWN': '🎯 AI Quant 종목 추천'
    };
    return map[intent] || '🎯 AI Quant 종목 추천';
}

function formatSafeValue(val, suffix = '', precision = 1) {
    if (val === null || val === undefined || isNaN(val)) {
        return '-';
    }
    if (typeof val === 'number') {
        return val.toFixed(precision) + suffix;
    }
    return val + suffix;
}

// ─────────────────────────────────────────────────────────────
// 🎯 QNA_RECOMMEND_ACTION_F11A: 비동기 요청 식별자 & 결과 닫기 & Forward Test 연동
// ─────────────────────────────────────────────────────────────
let _recCurrentRequestId = 0;

/**
 * 🎯 추천 결과 영역(recAnswerCard) 전체 닫기
 * - 추천 결과 전체 숨김 및 내용 초기화
 * - 진행 중인 비동기 응답(fetch / polling) 취소 및 재노출 방지
 * - 추천 질문 6개 칩, textarea, 실행 버튼은 100% 정상 유지
 * - DB DELETE 및 백엔드 API 호출 0건
 */
function clearRecommendResult(e) {
    if (e) {
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        if (typeof e.preventDefault === 'function') e.preventDefault();
    }
    _recCurrentRequestId++; // 비동기 응답 식별자 무효화 (닫힌 창 다시 열림 원천 방지)
    _stopRecommendPoll();
    _releaseRecommendButton();

    const cardEl = document.getElementById('recAnswerCard');
    if (cardEl) {
        cardEl.style.display = 'none';
        cardEl.innerHTML = '';
    }
}
window.clearRecommendResult = clearRecommendResult;

/**
 * 🧪 추천 종목을 Forward Test 화면으로 연결하고 자동 선택
 * 1. Forward Test 화면 전환 (기존 switchAssetType 재사용)
 * 2. 해당 종목 자동 선택 (기존 ftSelectStock 호출 -> 실시간 의사결정 분석 수행)
 * 3. 분석 패널 표시 및 해당 영역으로 스크롤 이동
 * 4. 사용자가 '추적 시작' 클릭 시에만 D0 등록됨 (DB 변경 0건 보존)
 * - STOCK / ETF 모두 완벽 지원
 * - 기존 중복 등록 보호 로직 그대로 재사용
 */
function addRecommendStockToForwardTest(ticker, name, assetType = 'STOCK') {
    if (!ticker) return;

    // 1. Forward Test 화면 전환
    switchAssetType('FORWARD_TEST');

    // 2. 종목 자동 선택 및 실시간 의사결정 분석 로드
    ftSelectStock(ticker, name, assetType);

    // 3. 분석 패널로 스크롤 이동
    setTimeout(() => {
        const panel = document.getElementById('ftAnalysisPanel');
        if (panel) {
            panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }, 250);
}
window.addRecommendStockToForwardTest = addRecommendStockToForwardTest;

function renderRecommendError(errorMsg, reqId) {
    if (reqId && reqId !== _recCurrentRequestId) return;
    const cardEl = document.getElementById('recAnswerCard');
    if (!cardEl) return;
    cardEl.style.display = 'block';
    cardEl.innerHTML = `
        <div style="position: relative; padding: 16px; background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3); border-radius: 10px; color: #fca5a5;">
            <button type="button" class="rec-close-btn" onclick="clearRecommendResult(event)" title="닫기" aria-label="닫기" style="position: absolute; top: 10px; right: 10px; background: none; border: none; color: #fca5a5; font-size: 19px; font-weight: 700; cursor: pointer; padding: 2px 7px; border-radius: 4px; line-height: 1;">×</button>
            <div style="font-size: 14px; font-weight: 800; margin-bottom: 6px; display: flex; align-items: center; gap: 6px;">
                ⚠️ 분석 요청 처리 실패
            </div>
            <div style="font-size: 12.5px; line-height: 1.5; color: #fecdd3;">
                ${escapeHtml(errorMsg)}
            </div>
        </div>
    `;
}

function renderRecommendResult(data, reqId) {
    if (reqId && reqId !== _recCurrentRequestId) return;
    const cardEl = document.getElementById('recAnswerCard');
    if (!cardEl) return;

    cardEl.style.display = 'block';

    const intentLabel = getRecIntentLabel(data.intent);
    const elapsedSec = data.elapsed_ms ? (data.elapsed_ms / 1000).toFixed(2) : '-';

    let html = `
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; border-bottom: 1px dashed rgba(56, 189, 248, 0.3); padding-bottom: 10px;">
            <div style="font-size: 15px; font-weight: 800; color: #38bdf8; display: flex; align-items: center; gap: 8px;">
                ${intentLabel}
            </div>
            <div style="display: flex; align-items: center; gap: 10px;">
                <span style="font-size: 11.5px; color: #94a3b8; font-weight: 600;">
                    분석시간 ${elapsedSec}초
                </span>
                <button type="button" class="rec-close-btn" onclick="clearRecommendResult(event)" title="추천 결과 닫기" aria-label="추천 결과 닫기" style="background: none; border: none; color: #94a3b8; font-size: 19px; font-weight: 700; cursor: pointer; padding: 2px 7px; border-radius: 4px; line-height: 1;">×</button>
            </div>
        </div>
        <div style="font-size: 13px; color: #f1f5f9; font-weight: 600; margin-bottom: 12px; line-height: 1.5;">
            ${escapeHtml(data.message || '')}
        </div>
    `;

    // STALE 데이터 배너
    if (data.stale === true) {
        const asOf = data.data_as_of ? ` (기준: ${data.data_as_of})` : '';
        html += `
            <div style="font-size: 12px; color: #f59e0b; background: rgba(245,158,11,0.08); border: 1px solid rgba(245,158,11,0.3); padding: 8px 12px; border-radius: 8px; margin-bottom: 12px; display: flex; align-items: center; gap: 6px;">
                ⚠️ 이전 분석 데이터를 임시 표시 중입니다${escapeHtml(asOf)}. 최신 데이터로 자동 갱신 중입니다.
            </div>
        `;
    }

    if (data.requested_count > data.returned_count && data.returned_count > 0) {
        html += `
            <div style="font-size: 12px; color: #f59e0b; background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.25); padding: 8px 12px; border-radius: 8px; margin-bottom: 12px;">
                요청한 ${data.requested_count}개 중 현재 기준을 충족한 종목은 ${data.returned_count}개입니다.
            </div>
        `;
    }

    const results = data.results || [];
    if (results.length === 0) {
        html += `
            <div style="padding: 18px; background: rgba(30, 41, 59, 0.5); border-radius: 10px; border: 1px solid rgba(255, 255, 255, 0.1); text-align: center; color: #cbd5e1; font-size: 13px;">
                현재 조건에 부합하는 종목이 없습니다.
            </div>
        `;
    } else {
        html += `<div style="display: flex; flex-direction: column; gap: 12px;">`;
        results.forEach((item, idx) => {
            const rank = idx + 1;
            const priceStr = item.price ? Number(item.price).toLocaleString() + '원' : '-';
            const gradeBadge = getRecGradeBadge(item.grade);
            const confBadge = getRecConfidenceBadge(item.confidence);
            const reasons = item.reasons || [];

            // ETF 메타데이터 배지 (Base Type & Strategy Flags)
            let etfBadgesHtml = '';
            if (item.asset_type === 'ETF') {
                const baseTypeMap = {
                    'KOR_EQUITY': '국내주식형',
                    'GLOBAL_EQUITY': '해외주식형',
                    'BOND_RATE': '채권/금리형',
                    'COMMODITY': '원자재형',
                    'CURRENCY': '통화형',
                    'MULTI_ASSET': '혼합자산형',
                    'OTHER': '기타 ETF'
                };
                if (item.etf_base_type && baseTypeMap[item.etf_base_type]) {
                    etfBadgesHtml += `<span style="font-size: 11px; padding: 1px 7px; border-radius: 4px; background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.4); font-weight: 700;">${baseTypeMap[item.etf_base_type]}</span>`;
                }

                const flags = item.strategy_flags || [];
                flags.forEach(flag => {
                    if (flag === 'LEVERAGED') {
                        etfBadgesHtml += `<span style="font-size: 11px; padding: 1px 7px; border-radius: 4px; background: rgba(239, 68, 68, 0.2); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.5); font-weight: 800;">레버리지 · 고위험</span>`;
                    } else if (flag === 'INVERSE') {
                        etfBadgesHtml += `<span style="font-size: 11px; padding: 1px 7px; border-radius: 4px; background: rgba(239, 68, 68, 0.2); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.5); font-weight: 800;">인버스 · 고위험</span>`;
                    } else if (flag === 'ACTIVE') {
                        etfBadgesHtml += `<span style="font-size: 11px; padding: 1px 6px; border-radius: 4px; background: rgba(168, 85, 247, 0.18); color: #c084fc; border: 1px solid rgba(168, 85, 247, 0.4); font-weight: 700;">액티브</span>`;
                    } else if (flag === 'HEDGED') {
                        etfBadgesHtml += `<span style="font-size: 11px; padding: 1px 6px; border-radius: 4px; background: rgba(52, 211, 153, 0.15); color: #34d399; border: 1px solid rgba(52, 211, 153, 0.4); font-weight: 700;">환헤지</span>`;
                    } else if (flag === 'COVERED_CALL') {
                        etfBadgesHtml += `<span style="font-size: 11px; padding: 1px 6px; border-radius: 4px; background: rgba(251, 191, 36, 0.18); color: #fbbf24; border: 1px solid rgba(251, 191, 36, 0.4); font-weight: 700;">커버드콜</span>`;
                    }
                });
            }

            html += `
                <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 12px; padding: 14px; box-shadow: 0 4px 16px rgba(0,0,0,0.2);">
                    <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; border-bottom: 1px solid rgba(255,255,255,0.08); padding-bottom: 8px;">
                        <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                            <span style="background: linear-gradient(135deg, #0284c7, #38bdf8); color: #0f172a; font-size: 11.5px; font-weight: 900; padding: 2px 7px; border-radius: 6px;">#${rank}</span>
                            <span style="font-size: 14.5px; font-weight: 800; color: #f8fafc;">${escapeHtml(item.name)}</span>
                            <span style="font-size: 12px; color: #94a3b8; font-family: monospace;">(${escapeHtml(item.ticker)})</span>
                            <span style="font-size: 11px; padding: 1px 6px; border-radius: 4px; background: rgba(255,255,255,0.1); color: #cbd5e1;">${escapeHtml(item.market || 'KOSPI')}</span>
                            ${etfBadgesHtml}
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                            <span style="font-size: 13.5px; font-weight: 700; color: #38bdf8;">${priceStr}</span>
                            ${gradeBadge}
                            ${confBadge}
                        </div>
                    </div>

                    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; font-size: 12px; margin-bottom: 10px; background: rgba(15, 23, 42, 0.5); padding: 10px; border-radius: 8px;">
                        <div><span style="color: #94a3b8;">수급 패턴:</span> <strong style="color: #38bdf8;">${escapeHtml(item.flow_pattern || '-')}</strong></div>
                        <div><span style="color: #94a3b8;">FFCS 점수:</span> <strong style="color: #f59e0b;">${formatSafeValue(item.ffcs, '점')}</strong></div>
                        <div><span style="color: #94a3b8;">TODAY ACTION:</span> <strong style="color: #10b981;">${escapeHtml(item.today_action || 'HOLD')}</strong></div>
                        <div><span style="color: #94a3b8;">6M 추세:</span> <strong style="${(item.trend_6m || 0) >= 0 ? 'color: #ef4444;' : 'color: #3b82f6;'}">${formatSafeValue(item.trend_6m, '%')}</strong></div>
                        <div><span style="color: #94a3b8;">RSI / RMI / MFI:</span> <span style="color: #e2e8f0;">${formatSafeValue(item.rsi)} / ${formatSafeValue(item.rmi)} / ${formatSafeValue(item.mfi)}</span></div>
                        <div><span style="color: #94a3b8;">MA60 / MA120:</span> <span style="color: #e2e8f0;">${item.ma60 ? item.ma60.toLocaleString() : '-'} / ${item.ma120 ? item.ma120.toLocaleString() : '-'}</span></div>
                    </div>

                    ${reasons.length > 0 ? `
                        <div style="font-size: 12px; color: #cbd5e1; background: rgba(56, 189, 248, 0.06); border-left: 3px solid #38bdf8; padding: 8px 10px; border-radius: 4px; margin-bottom: 8px;">
                            <div style="font-weight: 700; color: #38bdf8; margin-bottom: 4px;">💡 근거 및 투자 포인트:</div>
                            <ul style="margin: 0; padding-left: 16px; line-height: 1.5;">
                                ${reasons.map(r => `<li>${escapeHtml(r)}</li>`).join('')}
                            </ul>
                        </div>
                    ` : ''}

                    <!-- 🧪 Forward Test 연동 액션 버튼 -->
                    <div style="display: flex; justify-content: flex-end; margin-top: 10px; padding-top: 8px; border-top: 1px dashed rgba(255,255,255,0.08);">
                        <button type="button" class="btn-rec-forward" onclick="addRecommendStockToForwardTest('${escapeHtml(item.ticker)}', '${escapeHtml(item.name)}', '${escapeHtml(item.asset_type || 'STOCK')}')" style="background: rgba(2, 132, 199, 0.2); border: 1px solid rgba(56, 189, 248, 0.35); color: #38bdf8; font-size: 12px; font-weight: 700; padding: 5px 12px; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;">
                            🧪 Forward Test에 추가
                        </button>
                    </div>
                </div>
            `;
        });
        html += `</div>`;
    }

    cardEl.innerHTML = html;
}

// ─────────────────────────────────────────────────────────────
// Recommendation Snapshot Polling 상태 (중복 방지)
// ─────────────────────────────────────────────────────────────
let _recPollTimer = null;
let _recPollActive = false;
let _recPendingQuestion = null;  // polling 완료 후 재전송할 원본 질문

function _stopRecommendPoll() {
    if (_recPollTimer) {
        clearInterval(_recPollTimer);
        _recPollTimer = null;
    }
    _recPollActive = false;
}

function _renderRecommendPreparing(question, reqId) {
    if (reqId && reqId !== _recCurrentRequestId) return;
    const cardEl = document.getElementById('recAnswerCard');
    if (cardEl) {
        cardEl.style.display = 'block';
        cardEl.innerHTML = `
            <div id="recPreparingBox" style="position: relative; padding: 24px 16px; text-align: center; color: #38bdf8;">
                <button type="button" class="rec-close-btn" onclick="clearRecommendResult(event)" title="추천 요청 취소 및 닫기" aria-label="추천 결과 닫기" style="position: absolute; top: 8px; right: 8px; background: none; border: none; color: #94a3b8; font-size: 19px; font-weight: 700; cursor: pointer; padding: 2px 7px; border-radius: 4px; line-height: 1;">×</button>
                <div class="spinner" style="margin: 0 auto 14px auto; width: 32px; height: 32px; border: 3px solid rgba(56,189,248,0.2); border-top-color: #38bdf8; border-radius: 50%; animation: spin 1s linear infinite;"></div>
                <div style="font-size: 14.5px; font-weight: 800; margin-bottom: 8px;">전체시장 추천 데이터를 준비하고 있습니다.</div>
                <div style="font-size: 12px; color: #94a3b8; margin-bottom: 10px;">KOSPI·KOSDAQ 전체 수급·퀀트 스크리닝 중 (최대 150초)</div>
                <div id="recPrepProgressText" style="font-size: 11px; color: #64748b;">준비 상태를 확인하고 있습니다...</div>
            </div>
        `;
    }
}

async function _startRecommendPolling(question, reqId) {
    if (_recPollActive) return;  // 중복 poll 방지

    _recPollActive = true;
    _recPendingQuestion = question;
    const MAX_WAIT_MS = 150000;  // 150초
    const POLL_INTERVAL_MS = 3000;
    const startedAt = Date.now();
    let pollCount = 0;

    _recPollTimer = setInterval(async () => {
        if (!_recPollActive || (reqId && reqId !== _recCurrentRequestId)) {
            _stopRecommendPoll();
            return;
        }

        pollCount++;
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        const progressEl = document.getElementById('recPrepProgressText');
        if (progressEl) {
            progressEl.textContent = `데이터 준비 중... (${elapsed}초 경과 / 최대 150초)`;
        }

        // 타임아웃 초과
        if (Date.now() - startedAt > MAX_WAIT_MS) {
            _stopRecommendPoll();
            _releaseRecommendButton();
            if (reqId === _recCurrentRequestId) {
                renderRecommendError('전체시장 추천 데이터 준비 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.', reqId);
            }
            return;
        }

        try {
            const resp = await fetch('/api/recommend/status', { method: 'GET' });
            if (reqId && reqId !== _recCurrentRequestId) {
                _stopRecommendPoll();
                return;
            }
            if (!resp.ok) return;  // 서버 일시 오류는 무시하고 계속 polling
            const statusData = await resp.json();
            const snapStatus = statusData.status;

            if (snapStatus === 'READY') {
                // 준비 완료 → polling 종료 후 원본 질문 1회 자동 재전송
                _stopRecommendPoll();
                if (reqId !== _recCurrentRequestId) return;
                await _sendRecommendRequest(_recPendingQuestion, reqId);
            } else if (snapStatus === 'FAILED') {
                // 실패 → polling 종료 + 에러 안내
                _stopRecommendPoll();
                _releaseRecommendButton();
                if (reqId === _recCurrentRequestId) {
                    renderRecommendError('수급 데이터 준비에 실패했습니다. 잠시 후 다시 시도해 주세요.', reqId);
                }
            }
            // WARMING / EMPTY: 계속 polling
        } catch (e) {
            // 네트워크 오류는 무시하고 계속 polling
        }
    }, POLL_INTERVAL_MS);
}

function _releaseRecommendButton() {
    const btnSubmit = document.getElementById('btnRecSubmit');
    if (btnSubmit) {
        btnSubmit.disabled = false;
        btnSubmit.style.opacity = '1';
        btnSubmit.style.cursor = 'pointer';
    }
}

async function _sendRecommendRequest(question, reqId) {
    /** 실제 /api/recommend/ask POST 요청 전송 (타임아웃 10초 — 스냅샷 히트 전용) */
    if (reqId && reqId !== _recCurrentRequestId) return;

    const cardEl = document.getElementById('recAnswerCard');
    if (cardEl) {
        cardEl.style.display = 'block';
        cardEl.innerHTML = `
            <div style="position: relative; padding: 20px; text-align: center; color: #38bdf8;">
                <button type="button" class="rec-close-btn" onclick="clearRecommendResult(event)" title="닫기" aria-label="닫기" style="position: absolute; top: 8px; right: 8px; background: none; border: none; color: #94a3b8; font-size: 19px; font-weight: 700; cursor: pointer; padding: 2px 7px; border-radius: 4px; line-height: 1;">×</button>
                <div class="spinner" style="margin: 0 auto 10px auto; width: 24px; height: 24px; border: 3px solid rgba(56,189,248,0.2); border-top-color: #38bdf8; border-radius: 50%; animation: spin 1s linear infinite;"></div>
                <div style="font-size: 13px;">추천 결과를 불러오는 중...</div>
            </div>
        `;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);  // 스냅샷 히트 기준 10초

    try {
        const response = await fetch('/api/recommend/ask', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ question }),
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (reqId && reqId !== _recCurrentRequestId) return;

        if (!response.ok) {
            let errorText = `서버 응답 오류 (HTTP ${response.status})`;
            try {
                const errData = await response.json();
                if (errData.detail) errorText = errData.detail;
            } catch (e) {}
            throw new Error(errorText);
        }

        const data = await response.json();
        if (reqId && reqId !== _recCurrentRequestId) return;

        if (data.status === 'preparing') {
            // 재전송 후에도 preparing: 다시 polling 시작 (중복 방지됨)
            _renderRecommendPreparing(question, reqId);
            _startRecommendPolling(question, reqId);
        } else if (data.status === 'unavailable') {
            renderRecommendError(data.message || '현재 추천 엔진을 사용할 수 없습니다.', reqId);
        } else {
            renderRecommendResult(data, reqId);
        }
    } catch (err) {
        clearTimeout(timeoutId);
        if (reqId && reqId !== _recCurrentRequestId) return;
        if (err.name === 'AbortError') {
            renderRecommendError('추천 결과를 불러오는 중 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.', reqId);
        } else {
            renderRecommendError(`추천 분석 중 오류가 발생했습니다: ${err.message || '네트워크 연결 실패'}`, reqId);
        }
    } finally {
        if (reqId === _recCurrentRequestId) {
            _releaseRecommendButton();
        }
    }
}

async function submitRecommendQuestion() {
    const txtArea = document.getElementById('recQuestionText');
    const btnSubmit = document.getElementById('btnRecSubmit');
    const cardEl = document.getElementById('recAnswerCard');

    const question = txtArea ? txtArea.value.trim() : '';

    if (!question) {
        alert('추천 질문을 입력해 주세요.');
        if (txtArea) txtArea.focus();
        return;
    }

    // 중복 submit 방지 (버튼 이미 비활성화 || poll 진행 중)
    if (btnSubmit && btnSubmit.disabled) return;
    if (_recPollActive) return;

    const reqId = ++_recCurrentRequestId; // 고유 요청 ID 발급

    // 버튼 비활성화
    if (btnSubmit) {
        btnSubmit.disabled = true;
        btnSubmit.style.opacity = '0.6';
        btnSubmit.style.cursor = 'not-allowed';
    }

    // 초기 로딩 UI (닫기 버튼 포함)
    if (cardEl) {
        cardEl.style.display = 'block';
        cardEl.innerHTML = `
            <div style="position: relative; padding: 24px 16px; text-align: center; color: #38bdf8;">
                <button type="button" class="rec-close-btn" onclick="clearRecommendResult(event)" title="닫기" aria-label="닫기" style="position: absolute; top: 8px; right: 8px; background: none; border: none; color: #94a3b8; font-size: 19px; font-weight: 700; cursor: pointer; padding: 2px 7px; border-radius: 4px; line-height: 1;">×</button>
                <div class="spinner" style="margin: 0 auto 12px auto; width: 28px; height: 28px; border: 3px solid rgba(56, 189, 248, 0.2); border-top-color: #38bdf8; border-radius: 50%; animation: spin 1s linear infinite;"></div>
                <div style="font-size: 14.5px; font-weight: 800; margin-bottom: 6px;">전체 시장을 분석 중입니다...</div>
                <div style="font-size: 12px; color: #94a3b8;">추천 데이터 상태를 확인하고 있습니다...</div>
            </div>
        `;
    }

    // 최초 요청 전송 (타임아웃 15초 — 스냅샷 상태 확인용)
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    try {
        const response = await fetch('/api/recommend/ask', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ question }),
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (reqId !== _recCurrentRequestId) return; // 중간에 사용자가 닫은 경우 즉시 중단

        if (!response.ok) {
            let errorText = `서버 응답 오류 (HTTP ${response.status})`;
            try {
                const errData = await response.json();
                if (errData.detail) errorText = errData.detail;
            } catch (e) {}
            throw new Error(errorText);
        }

        const data = await response.json();
        if (reqId !== _recCurrentRequestId) return;

        if (data.status === 'preparing') {
            // 백엔드가 WARMING/EMPTY → Polling UX 시작
            _renderRecommendPreparing(question, reqId);
            await _startRecommendPolling(question, reqId);
            // 버튼은 polling 종료 시 _releaseRecommendButton()에서 해제
        } else if (data.status === 'unavailable') {
            renderRecommendError(data.message || '현재 추천 엔진을 사용할 수 없습니다.', reqId);
            _releaseRecommendButton();
        } else {
            renderRecommendResult(data, reqId);
            _releaseRecommendButton();
        }
    } catch (err) {
        clearTimeout(timeoutId);
        if (reqId !== _recCurrentRequestId) return;
        if (err.name === 'AbortError') {
            // 최초 요청 타임아웃 → 혹시 백엔드가 Cold Fetch 시도 중일 수 있음
            // Polling으로 전환하여 상태 재확인
            _renderRecommendPreparing(question, reqId);
            await _startRecommendPolling(question, reqId);
        } else {
            renderRecommendError(`추천 분석 중 오류가 발생했습니다: ${err.message || '네트워크 연결 실패'}`, reqId);
            _releaseRecommendButton();
        }
    }
}
window.submitRecommendQuestion = submitRecommendQuestion;


// DOMContentLoaded 이벤트 연결 (Ctrl+Enter / Cmd+Enter 바인딩)
document.addEventListener('DOMContentLoaded', function() {
    const recTxt = document.getElementById('recQuestionText');
    if (recTxt) {
        recTxt.addEventListener('keydown', function(e) {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submitRecommendQuestion();
            }
        });
    }
});

// 📱 모바일 PWA 최신 리소스 새로고침 기능 (7-E)
async function refreshMobileApp() {
    const btn = document.getElementById('refreshAppBtn');
    const icon = document.getElementById('refreshIcon');
    const text = document.getElementById('refreshText');

    try {
        if (btn) {
            btn.disabled = true;
            btn.style.opacity = '0.7';
            btn.style.cursor = 'wait';
        }
        if (icon) {
            icon.textContent = '↻';
            icon.style.display = 'inline-block';
            icon.style.animation = 'spin 1s linear infinite';
        }
        if (text) {
            text.textContent = '갱신 중...';
        }

        if ('serviceWorker' in navigator) {
            const reg = await navigator.serviceWorker.getRegistration();
            if (reg) {
                await reg.update();
                if (reg.waiting && reg.waiting.state === 'installed') {
                    reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
            }
        }
    } catch (e) {
        console.warn('Service Worker update check skipped:', e);
    } finally {
        window.location.reload();
    }
}
window.refreshMobileApp = refreshMobileApp;

// ============================================================================
// 📱 F11B-B: 모바일 PWA Android 뒤로가기 앱 종료 확인 UX (Single-Trap Pattern)
// ============================================================================
let isExitModalActive = false;
let isAppExiting = false;

function isMobileExitContext() {
    const ua = navigator.userAgent || '';
    const isMobileUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    const isTouchScreen = ('ontouchstart' in window || (navigator.maxTouchPoints && navigator.maxTouchPoints > 0));
    const isNarrowWidth = window.innerWidth <= 768;
    return isMobileUA || isStandalone || (isTouchScreen && isNarrowWidth);
}

function armExitTrap() {
    if (!isMobileExitContext() || isAppExiting) return;
    if (!history.state || history.state.page !== 'app_active') {
        try {
            history.pushState({ page: 'app_active' }, '');
        } catch (e) {
            console.warn('[F11B-B] pushState error:', e);
        }
    }
}

function showAppExitModal() {
    const modal = document.getElementById('appExitModal');
    if (modal) {
        modal.style.display = 'flex';
        isExitModalActive = true;
    }
}

function hideAppExitModal() {
    const modal = document.getElementById('appExitModal');
    if (modal) {
        modal.style.display = 'none';
        isExitModalActive = false;
    }
}

function handleMobilePopState(event) {
    if (!isMobileExitContext() || isAppExiting) {
        return;
    }

    if (isExitModalActive) {
        // 이미 종료 모달이 떠 있을 때 다시 뒤로가기를 누르면 트랩 유지
        armExitTrap();
        return;
    }

    // 2차 상세/차트/도움말 모달이 열려 있으면 해당 모달만 닫고 화면 유지
    if (typeof closeTopSecondaryModal === 'function' && closeTopSecondaryModal()) {
        armExitTrap();
        return;
    }

    // 현재가 종목 분석창이 열려 있으면 분석창만 닫고 현재가 검색 화면으로 복귀
    if (isQuoteAnalysisOpen) {
        closeSingleQuoteResult();
        armExitTrap();
        return;
    }

    showAppExitModal();
}

function cancelAppExit() {
    hideAppExitModal();
    // 취소: 현재 메뉴/화면 상태 100% 유지하며 트랩 1회 재충전
    armExitTrap();
}

function confirmAppExit() {
    isAppExiting = true;
    hideAppExitModal();

    // 1. PWA standalone 창 닫기 시도
    try {
        window.close();
    } catch (e) {
        console.warn('[F11B-B] window.close() prevented:', e);
    }

    // 2. 브라우저 history 뒤로가기 시도
    try {
        window.history.back();
    } catch (e) {
        console.warn('[F11B-B] history.back() error:', e);
    }

    // 3. 브라우저 보안 제약으로 닫히지 않을 경우 안전 종료 안내 오버레이 표시
    setTimeout(() => {
        const existingOverlay = document.getElementById('appExitedOverlay');
        if (!existingOverlay) {
            const overlay = document.createElement('div');
            overlay.id = 'appExitedOverlay';
            overlay.className = 'app-exit-overlay';
            overlay.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;background:#0f172a;z-index:999999;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#f8fafc;padding:24px;text-align:center;box-sizing:border-box;';
            overlay.innerHTML = `
                <div style="font-size:36px;margin-bottom:12px;">👋</div>
                <h3 style="font-size:18px;font-weight:800;margin:0 0 8px 0;color:#38bdf8;">앱이 종료되었습니다</h3>
                <p style="font-size:14px;color:#94a3b8;margin:0 0 20px 0;line-height:1.5;">홈 화면으로 이동하거나 브라우저 탭을 닫아주세요.</p>
                <button type="button" onclick="window.location.reload()" style="padding:10px 20px;border-radius:8px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:#cbd5e1;font-size:14px;font-weight:700;cursor:pointer;">앱 다시 시작</button>
            `;
            document.body.appendChild(overlay);
        }
    }, 300);
}

function initMobileExitHandler() {
    if (!isMobileExitContext()) {
        return;
    }

    // 초기 트랩 장전
    armExitTrap();

    // 첫 인터랙션(터치/클릭) 시 트랩 장전 보조 (브라우저 사용자 제스처 요구 대응)
    window.addEventListener('touchstart', armExitTrap, { once: true, passive: true });
    window.addEventListener('click', armExitTrap, { once: true, passive: true });

    // popstate 이벤트 바인딩
    window.removeEventListener('popstate', handleMobilePopState);
    window.addEventListener('popstate', handleMobilePopState);
}

// 전역 window 바인딩
window.initMobileExitHandler = initMobileExitHandler;
window.cancelAppExit = cancelAppExit;
window.confirmAppExit = confirmAppExit;
window.showAppExitModal = showAppExitModal;
window.hideAppExitModal = hideAppExitModal;

