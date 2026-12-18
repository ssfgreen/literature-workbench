import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  MAX_WPM,
  MIN_WPM,
  WPM_PRESETS,
  MAX_DIM,
  MIN_DIM,
  WPM_STEP,
  clampDim,
  clampWpm,
  isAround,
  loadSpeedSettings,
  peripheryRange,
  saveSpeedSettings,
  sentenceBack,
  speedWords,
  splitAtFocus,
  timeLeft,
  sentenceEnd,
  wordDelay,
  type Periphery,
  type SpeedSettings,
} from "../../utils/speedRead";

// Speed reading in focus mode: the abstract one word at a time, each in the same place, its focus letter
// in the middle and a little heavier than the rest. The current line or paragraph can show faintly
// under it. At the end, the whole abstract comes back.

/** Writing somewhere, so the keys are not for the reader. The speed menu and the opacity slider do not count. */
const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el) return false;
  if (el.tagName === "INPUT") return !["range", "checkbox", "radio", "button"].includes((el as HTMLInputElement).type);
  return el.tagName === "TEXTAREA" || el.isContentEditable;
};

/** A moment before the first word moves on, to settle the eye. */
const LEAD_IN_MS = 400;

const PERIPHERY: { value: Periphery; label: string; title: string }[] = [
  { value: "off", label: "Word only", title: "Show only the word" },
  { value: "line", label: "Line", title: "Show the current line faintly, below the word" },
  { value: "paragraph", label: "Paragraph", title: "Show the current paragraph faintly, below the word" },
  { value: "sentence-around", label: "Sentence around", title: "Show the sentence faintly round the word, moving so the word stays put" },
  { value: "paragraph-around", label: "Paragraph around", title: "Show the paragraph faintly round the word, moving so the word stays put" },
];

/** Words [a, b) as running text, hyphenated parts joined; `render` gives the current word its own markup. */
function runningText(words: { text: string; joined?: boolean }[], a: number, b: number, render: (i: number) => React.ReactNode) {
  const out: React.ReactNode[] = [];
  for (let i = a; i < b; i++) out.push(<React.Fragment key={i}>{i > a && !words[i].joined ? " " : ""}{render(i)}</React.Fragment>);
  return out;
}

/** Long words get smaller, so they fit either side of the marks. */
function fitScale(word: string): number {
  const n = Array.from(word).length;
  return n <= 13 ? 1 : Math.max(0.5, 13 / n);
}

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

interface Props {
  text: string;
  /** Leave speed reading, back to the abstract. */
  onExit: () => void;
  /** Something else (a passcode prompt) needs the keys: the reader pauses and leaves them alone. */
  keysPaused?: boolean;
}

export const SpeedReader: React.FC<Props> = ({ text, onExit, keysPaused }) => {
  const words = useMemo(() => speedWords(text), [text]);
  const [settings, setSettings] = useState<SpeedSettings>(loadSpeedSettings);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  // The first word after starting (or resuming) waits a moment longer.
  const leadIn = useRef(true);
  const periph = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLSpanElement>(null);
  const exit = useRef(onExit);
  exit.current = onExit;

  const update = useCallback((s: Partial<SpeedSettings>) => {
    setSettings((old) => {
      const next = { ...old, ...s, wpm: clampWpm(s.wpm ?? old.wpm), dim: clampDim(s.dim ?? old.dim) };
      saveSpeedSettings(next);
      return next;
    });
  }, []);

  const play = useCallback(() => {
    leadIn.current = true;
    setIndex((i) => (i >= words.length - 1 ? 0 : i));
    setPlaying(true);
  }, [words.length]);
  const pause = useCallback(() => setPlaying(false), []);
  const toggle = useCallback(() => (playing ? pause() : play()), [playing, pause, play]);
  const step = useCallback(
    (to: number) => {
      setPlaying(false);
      setIndex(Math.max(0, Math.min(words.length - 1, to)));
    },
    [words.length]
  );

  // The clock: each word stays up for its time, then the next; after the last, the whole abstract again.
  useEffect(() => {
    if (!playing || !words.length) return;
    const w = words[index];
    const wait = wordDelay(w.text, settings.wpm, sentenceEnd(words, index)) + (leadIn.current ? LEAD_IN_MS : 0);
    leadIn.current = false;
    const t = window.setTimeout(() => {
      if (index >= words.length - 1) exit.current();
      else setIndex(index + 1);
    }, wait);
    return () => window.clearTimeout(t);
  }, [playing, index, words, settings.wpm]);

  // Keys: Space plays and pauses, the arrows step a word (Shift for a sentence), up and down change the
  // speed, r starts again, s or Esc go back to the abstract.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (keysPaused || isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey || document.querySelector(".ah-pop")) return;
      const k = e.key;
      let used = true;
      if (k === " " || k === "Spacebar") toggle();
      else if (k === "ArrowLeft") step(e.shiftKey ? sentenceBack(words, index) : index - 1);
      else if (k === "ArrowRight") step(index + 1);
      else if (k === "ArrowUp") update({ wpm: settings.wpm + WPM_STEP });
      else if (k === "ArrowDown") update({ wpm: settings.wpm - WPM_STEP });
      else if (k === "r") {
        if (index !== 0 || !playing) leadIn.current = true;
        setIndex(0);
        setPlaying(true);
      } else if (k === "s" || k === "Escape") exit.current();
      else used = false;
      if (used) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    // Capture, so focus mode's own keys (the arrows move between works) wait while this is up.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [toggle, step, update, words, index, playing, settings.wpm, keysPaused]);
  // The clock stops behind a passcode prompt.
  useEffect(() => {
    if (keysPaused) setPlaying(false);
  }, [keysPaused]);

  // Keep the current word in sight in a long paragraph, scrolling only the periphery.
  useLayoutEffect(() => {
    const box = periph.current;
    const cur = current.current;
    if (!box || !cur) return;
    const top = cur.offsetTop - box.offsetTop;
    if (top < box.scrollTop || top + cur.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = Math.max(0, top - box.clientHeight / 3);
  }, [index, settings.periphery]);

  // Around the word: move the text so the focus letter sits on the fixed point, whatever its place in the text.
  const stage = useRef<HTMLDivElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const focusEl = useRef<HTMLSpanElement>(null);
  const around = isAround(settings.periphery);
  // A resize, a rotation or a font change moves the text: measure again.
  const [size, setSize] = useState(0);
  useEffect(() => {
    const st = stage.current;
    if (!around || !st || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => setSize((n) => n + 1));
    ro.observe(st);
    if (flow.current) ro.observe(flow.current);
    return () => ro.disconnect();
  }, [around]);
  useLayoutEffect(() => {
    const st = stage.current;
    const fl = flow.current;
    const f = focusEl.current;
    if (!around || !st || !fl || !f) return;
    // The flow is placed in the stage's padding box, where the marks are too.
    const box = fl.getBoundingClientRect();
    const r = f.getBoundingClientRect();
    const x = st.clientWidth / 2 - (r.left - box.left + r.width / 2);
    const y = st.clientHeight / 2 - (r.top - box.top + r.height / 2);
    fl.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }, [around, index, settings.periphery, words, size]);

  // The play button takes the focus when the reader opens, so the keys and Tab start from here.
  const playBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    playBtn.current?.focus({ preventScroll: true });
  }, []);

  if (!words.length) return null;
  const w = words[Math.min(index, words.length - 1)];
  const [pre, focus, post] = splitAtFocus(w.text);
  const [pa, pb] = peripheryRange(words, index, settings.periphery);
  const progress = words.length > 1 ? index / (words.length - 1) : 1;
  const presets: number[] = (WPM_PRESETS as readonly number[]).includes(settings.wpm)
    ? [...WPM_PRESETS]
    : [...WPM_PRESETS, settings.wpm].sort((a, b) => a - b);

  return (
    <section className="sr" aria-label="Speed reading" style={{ "--sr-dim": settings.dim } as React.CSSProperties}>
      <div
        className={`sr-stage ${around ? `is-around is-${settings.periphery}` : ""}`}
        ref={stage}
        onClick={toggle}
        title={playing ? "Pause (Space)" : "Play (Space)"}
      >
        {around ? (
          <div className="sr-flow" ref={flow} aria-hidden="true">
            {runningText(words, pa, pb, (i) =>
              i === index ? (
                <span className="sr-cur">
                  {pre}
                  <span className="sr-focus" ref={focusEl}>
                    {focus}
                  </span>
                  {post}
                </span>
              ) : (
                <span className={i < index ? "sr-read" : undefined}>{words[i].text}</span>
              )
            )}
          </div>
        ) : (
          <div className="sr-word" aria-live="off" style={{ "--sr-fit": fitScale(w.text) } as React.CSSProperties}>
            <span className="sr-pre">{pre}</span>
            <span className="sr-focus">{focus}</span>
            <span className="sr-post">{post}</span>
          </div>
        )}
        {!playing && <span className="sr-paused">Paused</span>}
      </div>
      <div className="sr-periph" ref={periph} aria-hidden="true" hidden={settings.periphery !== "line" && settings.periphery !== "paragraph"}>
        {(settings.periphery === "line" || settings.periphery === "paragraph") &&
          runningText(words, pa, pb, (at) => (
            <span
              ref={at === index ? current : undefined}
              className={at === index ? "sr-here" : at < index ? "sr-read" : undefined}
              onClick={() => step(at)}
            >
              {words[at].text}
            </span>
          ))}
      </div>
      <div
        className="sr-progress"
        role="progressbar"
        aria-label="Progress through the abstract"
        aria-valuemin={1}
        aria-valuemax={words.length}
        aria-valuenow={index + 1}
      >
        <div style={{ width: `${progress * 100}%` }} />
      </div>
      <div className="sr-controls">
        <div className="sr-group">
          <button className="sr-btn" onClick={() => step(sentenceBack(words, index))} title="Back a sentence (Shift+←)" aria-label="Back a sentence">
            ⏮
          </button>
          <button ref={playBtn} className="sr-btn sr-play" onClick={toggle} title={playing ? "Pause (Space)" : "Play (Space)"} aria-label={playing ? "Pause" : "Play"}>
            {playing ? "❚❚" : "▶"}
          </button>
          <button className="sr-btn" onClick={() => step(index + 1)} title="Next word (→)" aria-label="Next word">
            ⏭
          </button>
        </div>
        <div className="sr-group">
          <button
            className="sr-btn"
            onClick={() => update({ wpm: settings.wpm - WPM_STEP })}
            disabled={settings.wpm <= MIN_WPM}
            title="Slower (↓)"
            aria-label="Slower"
          >
            −
          </button>
          <select className="sr-wpm" value={settings.wpm} onChange={(e) => {
              update({ wpm: Number(e.target.value) });
              // Hand the keys back to the reader.
              e.currentTarget.blur();
            }} aria-label="Words per minute">
            {presets.map((n) => (
              <option key={n} value={n}>
                {n} wpm
              </option>
            ))}
          </select>
          <button
            className="sr-btn"
            onClick={() => update({ wpm: settings.wpm + WPM_STEP })}
            disabled={settings.wpm >= MAX_WPM}
            title="Faster (↑)"
            aria-label="Faster"
          >
            +
          </button>
        </div>
        <div className="sr-group sr-seg" role="group" aria-label="Around the word">
          {PERIPHERY.map((p) => (
            <button
              key={p.value}
              aria-pressed={settings.periphery === p.value}
              className={`sr-segbtn ${settings.periphery === p.value ? "on" : ""}`}
              onClick={() => update({ periphery: p.value })}
              title={p.title}
            >
              {p.label}
            </button>
          ))}
        </div>
        {settings.periphery !== "off" && (
          <label className="sr-group sr-dim" title="How strongly the text round the word shows">
            Opacity
            <input
              type="range"
              min={MIN_DIM}
              max={MAX_DIM}
              step={0.05}
              value={settings.dim}
              onChange={(e) => update({ dim: Number(e.target.value) })}
              aria-label="Opacity of the text round the word"
            />
            <span className="sr-dim-val">{Math.round(settings.dim * 100)}%</span>
          </label>
        )}
        <span className="sr-count">
          {index + 1} of {words.length} · {clock(timeLeft(words, index, settings.wpm))} left
          {around && !playing ? " · Paused" : ""}
        </span>
        <button className="proj-focus-quiet sr-exit" onClick={onExit} title="Back to the abstract (s)">
          Show abstract
        </button>
      </div>
    </section>
  );
};
