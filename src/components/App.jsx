import { useEffect, useRef, useState } from 'react';
import { createGame } from '../game/engine.js';
import GameCanvas from './GameCanvas.jsx';
import ScoreHUD from './ScoreHUD.jsx';
import EffectBar from './EffectBar.jsx';
import StartOverlay from './StartOverlay.jsx';
import GameOverOverlay from './GameOverOverlay.jsx';
import ReviveOverlay from './ReviveOverlay.jsx';
import AchievementsView from './AchievementsView.jsx';
import UpgradesView from './UpgradesView.jsx';
import SettingsView from './SettingsView.jsx';
import CreditsView from './CreditsView.jsx';
import SettingsButton from './SettingsButton.jsx';
import CharacterButton from './CharacterButton.jsx';
import CharacterView from './CharacterView.jsx';
import MoveHint from './MoveHint.jsx';
import FullscreenButton from './FullscreenButton.jsx';
import BadgeArt from './BadgeArt.jsx';
import { achievementArt, preloadBadgeArt } from '../game/badgeArt.js';
import { installClickSounds, playSfx } from '../game/audio.js';
import { installReliableClicks } from '../game/buttons.js';
import { initAds, shouldOfferDouble, showRewardedAd } from '../game/ads.js';
import { subscribeUnlocks } from '../game/achievements.js';
import { rewardForAchievement } from '../game/wardrobe.js';
import { requestSync } from '../game/cloudSave.js';
import { pushHighScore } from '../game/playGames.js';
import { shouldShowPlayGamesPrompt } from '../game/playGamesPrompt.js';
import { subscribeNotifications } from '../game/notify.js';
import PlayGamesPrompt from './PlayGamesPrompt.jsx';

const MOVE_HINT_MS = 10000;

// Notifications show one after another, never on top of each other
const TOAST_MS        = 2200;
const REWARD_TOAST_MS = 3000; // a little longer when there's a reward to read
let toastSeq = 0;

// Safe area insets (system bars, camera cutout), measured through invisible
// probes sized by them, so a change to any inset shows up as a resize too.
// Capacitor's SystemBars plugin sets --safe-area-inset-*; browsers have env().
const SAFE_SIDES = ['top', 'right', 'bottom', 'left'];
function makeSafeAreaProbe(side) {
    const probe = document.createElement('div');
    const size = `var(--safe-area-inset-${side}, env(safe-area-inset-${side}, 0px))`;
    const vertical = side === 'top' || side === 'bottom';
    probe.style.cssText = 'position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;'
        + (vertical ? `width:1px;height:${size}` : `height:1px;width:${size}`);
    document.body.appendChild(probe);
    return probe;
}

// The UI is laid out once at this width (1080x2400 / 2.5) and scaled to fit the
// game area, so it looks the same on every screen, just larger or smaller.
const UI_WIDTH = 432;

export default function App() {
    const canvasRef = useRef(null);
    const engineRef = useRef(null);

    // Defaults so nothing dereferences undefined before the first snapshot
    const [snapshot, setSnapshot] = useState({
        gameState:    'idle',
        score:        0,
        highScore:    0,
        coins:        0,
        activeEffects: [],
        gold:         0,
        justSaved:    false,
    });

    const [view, setView] = useState('menu');
    // Queued notifications: { key, kind: 'achievement' | 'save' | 'message', id, title, reward, text }
    const [toasts, setToasts] = useState([]);
    // Rewarded "2x gold" offer for the current game over: null, or
    // { state: 'offer' | 'watching' | 'done' | 'failed', amount }
    const [adOffer, setAdOffer] = useState(null);
    // Ad revive offer while the run waits in the 'revive' state: true while
    // the ad is loading or showing. reviveNote explains a revive that didn't
    // happen on the game over screen: null, 'closed' or 'failed'.
    const [reviveWatching, setReviveWatching] = useState(false);
    const [reviveNote, setReviveNote] = useState(null);
    // Start time of a first-ever run (no high score yet); drives the move hint
    const [moveHintRun, setMoveHintRun] = useState(null);

    // viewRef lets the empty-deps keydown effect read current view without re-subscribing
    const viewRef = useRef('menu');
    const wrapperRef = useRef(null);
    const uiRef = useRef(null);
    useEffect(() => { viewRef.current = view; }, [view]);
    useEffect(() => installClickSounds(wrapperRef.current), []);
    useEffect(() => installReliableClicks(wrapperRef.current), []);
    useEffect(() => { initAds(); }, []);
    // Badge art is ready before any screen or toast needs it
    useEffect(() => { preloadBadgeArt(); }, []);

    // ── UI scaling — keep the UI layer covering the game area at any size ────
    useEffect(() => {
        const wrapper = wrapperRef.current;
        const ui = uiRef.current;
        if (!wrapper || !ui) return;
        const probes = Object.fromEntries(SAFE_SIDES.map(side => [side, makeSafeAreaProbe(side)]));

        function fitUi() {
            const scale = wrapper.clientWidth / UI_WIDTH;
            if (!scale) return; // not laid out yet
            ui.style.setProperty('--ui-scale', scale);
            ui.style.height = `${wrapper.clientHeight / scale}px`;
            // The game keeps drawing edge to edge, under the bars and the cutout;
            // only the UI steps in, by however much of each inset overlaps the
            // game area (on a wide or landscape screen the game is centered and
            // usually clear of them)
            const rect = wrapper.getBoundingClientRect();
            const viewW = document.documentElement.clientWidth;
            const viewH = document.documentElement.clientHeight;
            const overlap = {
                top:    probes.top.offsetHeight - rect.top,
                bottom: probes.bottom.offsetHeight - (viewH - rect.bottom),
                left:   probes.left.offsetWidth - rect.left,
                right:  probes.right.offsetWidth - (viewW - rect.right),
            };
            for (const side of SAFE_SIDES) {
                ui.style.setProperty(`--safe-${side}`, `${Math.max(0, overlap[side]) / scale}px`);
            }
        }
        fitUi();
        const observer = new ResizeObserver(fitUi);
        observer.observe(wrapper);
        for (const side of SAFE_SIDES) observer.observe(probes[side]);
        window.addEventListener('resize', fitUi);
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', fitUi);
            for (const side of SAFE_SIDES) probes[side].remove();
        };
    }, []);

    // ── Main menu handler ─────────────────────────────────────────────────────
    function handleMainMenu() {
        const engine = engineRef.current;
        if (!engine) return;
        engine.toMenu();
        setView('menu');
        viewRef.current = 'menu';
    }

    function handleGameOverUpgrades() {
        const engine = engineRef.current;
        if (!engine) return;
        engine.toMenu();
        setView('upgrades');
        viewRef.current = 'upgrades';
    }

    // ── Single start/restart handler ─────────────────────────────────────────
    function handleStart() {
        const engine = engineRef.current;
        if (!engine) return;
        // Amendment #1: reset view to 'menu' before starting so Space-to-restart
        // is never gated by a stale 'achievements' view value.
        setView('menu');
        viewRef.current = 'menu';
        engine.reset();  // clears state, emits idle snapshot
        setMoveHintRun(engine.getSnapshot().highScore === 0 ? Date.now() : null);
        engine.start();  // sets gameState='running', starts RAF loop
    }

    // ── Engine lifecycle ──────────────────────────────────────────────────────
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || engineRef.current) return; // guard against StrictMode double-invoke

        const engine = createGame(canvas);
        engineRef.current = engine;

        // Sync engine snapshots into React state
        const unsub = engine.subscribe(snap => setSnapshot({ ...snap }));

        // Start the RAF draw loop in idle mode (no gameplay yet)
        engine.startLoop();

        // Set React state to match the engine's initial snapshot
        setSnapshot(engine.getSnapshot());

        // ── Keyboard input ────────────────────────────────────────────────────
        let leftHeld  = false;
        let rightHeld = false;

        function sendInput() {
            engine.setInput(leftHeld, rightHeld);
        }

        function onKeyDown(e) {
            if (e.code === 'ArrowLeft' || e.code === 'KeyA') {
                e.preventDefault();
                leftHeld = true;
                sendInput();
            }
            if (e.code === 'ArrowRight' || e.code === 'KeyD') {
                e.preventDefault();
                rightHeld = true;
                sendInput();
            }
            // Space: start/restart — but not when overlay screens are open
            if (e.code === 'Space') {
                e.preventDefault();
                const state = engine.getSnapshot().gameState;
                if (state !== 'running' && state !== 'revive' && viewRef.current === 'menu') {
                    handleStart();
                }
            }
        }

        function onKeyUp(e) {
            if (e.code === 'ArrowLeft'  || e.code === 'KeyA') {
                leftHeld = false;
                sendInput();
            }
            if (e.code === 'ArrowRight' || e.code === 'KeyD') {
                rightHeld = false;
                sendInput();
            }
        }

        // ── Touch input ───────────────────────────────────────────────────────
        // The newest finger still on the screen steers. A thumb often presses
        // one side before the other has lifted (or a gripping finger rests on
        // the screen), so following the first finger would ignore the new press.
        let heldTouches = []; // identifiers, oldest first

        function steerWithNewestTouch(e) {
            const touches = Array.from(e.touches);
            heldTouches = heldTouches.filter(id => touches.some(t => t.identifier === id));
            const newest = heldTouches[heldTouches.length - 1];
            const touch = touches.find(t => t.identifier === newest);
            if (!touch) {
                engine.clearDragTarget();
                return;
            }
            if (engine.getSnapshot().gameState !== 'running') return;
            if (!wrapperRef.current) return;
            const rect = wrapperRef.current.getBoundingClientRect();
            engine.setDragTargetFromClient(touch.clientX, rect.left, rect.width);
        }

        function onTouchStart(e) {
            // Tracked in every state, so a finger already down when a run starts still counts
            for (const t of e.changedTouches) heldTouches.push(t.identifier);
            steerWithNewestTouch(e);
            if (engine.getSnapshot().gameState === 'running') e.preventDefault();
        }

        function onTouchMove(e) {
            steerWithNewestTouch(e);
            if (engine.getSnapshot().gameState === 'running') e.preventDefault();
        }

        function onTouchEnd(e) {
            steerWithNewestTouch(e);
        }

        const wrapper = wrapperRef.current;

        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('keyup',   onKeyUp);

        if (wrapper) {
            wrapper.addEventListener('touchstart', onTouchStart, { passive: false });
            wrapper.addEventListener('touchmove', onTouchMove, { passive: false });
            wrapper.addEventListener('touchend', onTouchEnd, { passive: false });
            wrapper.addEventListener('touchcancel', onTouchEnd, { passive: false });
        }

        return () => {
            engine.stop();
            unsub();
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('keyup',   onKeyUp);
            if (wrapper) {
                wrapper.removeEventListener('touchstart', onTouchStart);
                wrapper.removeEventListener('touchmove', onTouchMove);
                wrapper.removeEventListener('touchend', onTouchEnd);
                wrapper.removeEventListener('touchcancel', onTouchEnd);
            }
            engineRef.current = null;
        };
    }, []); // empty deps: run once per mount

    // ── Play Games prompt — once, on the title screen, for players not signed in
    // Only opens over the bare title screen: if a run or another screen has
    // started by the time the sign-in check answers, it waits for the next launch.
    useEffect(() => {
        let cancelled = false;
        shouldShowPlayGamesPrompt().then(show => {
            if (!show || cancelled) return;
            if (engineRef.current?.getSnapshot().gameState !== 'idle' || viewRef.current !== 'menu') return;
            setView('playGames');
            viewRef.current = 'playGames';
        });
        return () => { cancelled = true; };
    }, []);

    // ── Notifications — achievements (from anywhere) and the jetpack save ─────
    // Unlocks that land together are queued and shown one after another, each
    // with its own sound, and mention the wardrobe item they unlock
    function queueToast(toast) {
        setToasts(q => [...q, { key: ++toastSeq, ...toast }]);
    }

    useEffect(() => subscribeUnlocks(def => {
        const reward = rewardForAchievement(def.id)?.name;
        queueToast({ kind: 'achievement', id: def.id, title: def.title, reward });
    }), []);

    // Plain messages from other screens (see notify.js)
    useEffect(() => subscribeNotifications(text => queueToast({ kind: 'message', text })), []);

    const toast = toasts[0] || null;
    useEffect(() => {
        if (!toast) return;
        if (toast.kind === 'achievement') playSfx('achievement');
        const t = setTimeout(() => setToasts(q => q.slice(1)), toast.reward ? REWARD_TOAST_MS : TOAST_MS);
        return () => clearTimeout(t);
    }, [toast?.key]); // once per notification, not on every re-render

    // The title screen cameos only play while the menu itself is up
    useEffect(() => {
        engineRef.current?.setTitleCameos(snapshot.gameState === 'idle' && view === 'menu');
    }, [snapshot.gameState, view]);

    // ── Move hint — visible for the first 10s of a run while there's no high score
    useEffect(() => {
        if (moveHintRun !== null) {
            const t = setTimeout(() => setMoveHintRun(null), MOVE_HINT_MS);
            return () => clearTimeout(t);
        }
    }, [moveHintRun]);

    // ── Save toast — queued when the jetpack revive activates ─────────────────
    useEffect(() => {
        if (snapshot.justSaved) queueToast({ kind: 'save' });
    }, [snapshot.justSaved]);

    // ── Cloud save — uploaded as each run ends (and when the app is put away) ──
    useEffect(() => {
        if (snapshot.gameState === 'gameover') {
            requestSync();
            pushHighScore(); // the leaderboard keeps the player's best
        }
    }, [snapshot.gameState]);

    // ── Rewarded ad offer — decided once as each run ends ──────────────────────
    useEffect(() => {
        if (snapshot.gameState !== 'gameover') {
            setAdOffer(null);
            return;
        }
        const runGold = snapshot.runGold || 0;
        // A run that was offered the ad revive never also gets the 2x offer
        if (shouldOfferDouble(runGold, snapshot.adReviveOffered)) setAdOffer({ state: 'offer', amount: runGold });
    }, [snapshot.gameState]); // only when the state changes, not on every snapshot

    async function handleWatchAd() {
        setAdOffer(o => ({ ...o, state: 'watching' }));
        const result = await showRewardedAd(); // 'rewarded' | 'closed' | 'unavailable'
        const amount = result === 'rewarded' ? engineRef.current?.claimRunGoldBonus() : 0;
        const state = amount ? 'done' : result === 'closed' ? 'closed' : 'failed';
        setAdOffer(o => (o ? { ...o, state } : o));
    }

    // ── Ad revive — the run is paused on a fatal fall, waiting for an answer ──
    useEffect(() => {
        if (snapshot.gameState === 'running') setReviveNote(null);
        if (snapshot.gameState !== 'revive') setReviveWatching(false);
    }, [snapshot.gameState]);

    async function handleReviveWatch() {
        setReviveWatching(true);
        const result = await showRewardedAd(); // 'rewarded' | 'closed' | 'unavailable'
        const engine = engineRef.current;
        if (!engine) return;
        if (result === 'rewarded' && engine.reviveWithJetpack()) return;
        setReviveNote(result === 'closed' ? 'closed' : 'failed');
        engine.declineRevive();
    }

    function handleReviveDecline() {
        engineRef.current?.declineRevive();
    }

    const { gameState, score, highScore, activeEffects, gold } = snapshot;

    // Screens that open over both the title and the game over screen
    const sharedView =
        view === 'settings'  ? <SettingsView onBack={() => setView('menu')} onCredits={() => setView('credits')} /> :
        view === 'credits'   ? <CreditsView onBack={() => setView('settings')} /> :
        view === 'character' ? <CharacterView onBack={() => setView('menu')} /> :
        null;

    return (
        <div className="game-wrapper" ref={wrapperRef}>
            <GameCanvas ref={canvasRef} />
            <div className="ui-layer" ref={uiRef}>
                <ScoreHUD score={score} highScore={highScore} gold={gold} />
                {/* Title and game over screens share the character, settings and full screen buttons */}
                {(gameState === 'idle' || gameState === 'gameover') && view === 'menu' && (
                    <>
                        <CharacterButton onClick={() => setView('character')} />
                        <SettingsButton onClick={() => setView('settings')} />
                        <FullscreenButton />
                    </>
                )}
                {activeEffects.length > 0 && <EffectBar effects={activeEffects} />}
                <MoveHint visible={gameState === 'running' && moveHintRun !== null} />
                {gameState === 'idle' && (
                    sharedView ?? (
                        view === 'playGames'
                            ? <PlayGamesPrompt onDone={() => setView('menu')} />
                            : view === 'achievements'
                            ? <AchievementsView onBack={() => setView('menu')} />
                            : view === 'upgrades'
                                ? <UpgradesView onBack={() => setView('menu')} />
                                : <StartOverlay onPlay={handleStart} onAchievements={() => setView('achievements')} onUpgrades={() => setView('upgrades')} />
                    )
                )}
                {gameState === 'revive' && (
                    <ReviveOverlay
                        score={score}
                        watching={reviveWatching}
                        onWatch={handleReviveWatch}
                        onDecline={handleReviveDecline}
                    />
                )}
                {gameState === 'gameover' && (
                    sharedView ?? (
                        <GameOverOverlay
                            score={score}
                            highScore={highScore}
                            onRestart={handleStart}
                            onUpgrades={handleGameOverUpgrades}
                            onMenu={handleMainMenu}
                            offer={adOffer && { ...adOffer, onWatch: handleWatchAd }}
                            reviveNote={reviveNote}
                        />
                    )
                )}
                {toast && (
                    <div className={'toast' + (toast.kind === 'achievement' ? ' toast-achievement' : '')} key={toast.key}>
                        {toast.kind === 'save'
                            ? 'Saved by your Ctrl+Z Jetpack!'
                            : toast.kind === 'message'
                            ? toast.text
                            : <>
                                <BadgeArt src={achievementArt(toast.id)} size={40} />
                                <div className="toast-text">
                                    <span>Achievement unlocked: {toast.title}</span>
                                    {toast.reward && <span className="toast-reward">Unlocked: {toast.reward}</span>}
                                </div>
                            </>}
                    </div>
                )}
            </div>
        </div>
    );
}
