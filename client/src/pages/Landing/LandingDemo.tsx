import { useEffect, useRef, useState } from 'react';

const EXERCISES = [
  { id: 'squat', name: '深蹲', duration: 2400 },
  { id: 'push_up', name: '俯卧撑', duration: 2100 },
  { id: 'jumping_jack', name: '开合跳', duration: 1450 },
  { id: 'high_knees', name: '高抬腿', duration: 1600 },
] as const;

type Exercise = (typeof EXERCISES)[number];
type Point = [x: number, y: number];

const WIDTH = 300;
const HEIGHT = 256;
const STAGE_TOP = 32;
const FLOOR = 275;
const BOSS_HP = 100;
const DAMAGE_PER_REP = 10;
const XP_PER_REP = 10;
const XP_GOAL = 200;
const REPS_TO_DEFEAT = BOSS_HP / DAMAGE_PER_REP;

function segment([x, y]: Point, length: number, angle: number): Point {
  return [x + length * Math.sin(angle), y + length * Math.cos(angle)];
}

function poseFor(exercise: Exercise['id'], phase: number): Point[][] {
  const bend = (1 - Math.cos(2 * Math.PI * phase)) / 2;

  if (exercise === 'squat') {
    const neck: Point = [150, 109 + 58 * bend];
    const waist: Point = [150, 166 + 64 * bend];
    const paths: Point[][] = [[[150, neck[1] - 26], neck, waist]];
    const shoulders: Point[] = [];
    const hips: Point[] = [];
    for (const side of [-1, 1]) {
      const shoulder: Point = [150 + side * 22, neck[1] + 5];
      const hip: Point = [150 + side * 16, waist[1]];
      const knee: Point = [150 + side * (28 + 25 * bend), 218 + 16 * bend];
      const ankle: Point = [150 + side * 38, FLOOR - 5];
      const elbow = segment(shoulder, 34, side * (0.3 + 1.15 * bend));
      const wrist = segment(elbow, 32, side * (0.45 + 1.85 * bend));
      shoulders.push(shoulder);
      hips.push(hip);
      paths.push([shoulder, elbow, wrist], [hip, knee, ankle, [ankle[0] + side * 10, FLOOR]]);
    }
    paths.push(shoulders, hips);
    return paths;
  }

  if (exercise === 'push_up') {
    const toes: Point = [246, FLOOR];
    const ankle = segment(toes, 14, Math.PI + 0.37);
    const slope = -Math.PI / 2 - (0.42 - 0.34 * bend);
    const knee = segment(ankle, 48, slope);
    const hip = segment(knee, 56, slope);
    const shoulder = segment(hip, 62, slope);
    const head = segment(shoulder, 29, slope - 0.23);
    const wrist: Point = [84, FLOOR - 3];
    const dx = wrist[0] - shoulder[0];
    const dy = wrist[1] - shoulder[1];
    const reach = Math.hypot(dx, dy);
    // Intersect two arm segments so the wrist stays planted as the elbow bends.
    const offset = Math.sqrt(41 ** 2 - (reach / 2) ** 2);
    const elbow: Point = [
      shoulder[0] + dx / 2 + dy / reach * offset,
      shoulder[1] + dy / 2 - dx / reach * offset,
    ];
    return [[head, shoulder, hip, knee, ankle, toes], [shoulder, elbow, wrist, [72, FLOOR]]];
  }

  const jump = exercise === 'jumping_jack';
  const stride = Math.sin(2 * Math.PI * phase);
  const stanceAngle = 0.04 + 0.64 * bend;
  const lift = jump
    ? 16 * Math.sin(Math.PI * bend) - 106 * (1 - Math.cos(stanceAngle))
    : 7 * stride ** 2;
  const sway = jump ? 0 : 7 * stride;
  const neck: Point = [150 + sway, 109 - lift];
  const waist: Point = [150 + sway, 166 - lift];
  const head: Point = [neck[0], neck[1] - 26];
  const paths: Point[][] = [[head, neck, waist]];

  for (const side of [-1, 1]) {
    const shoulder: Point = [neck[0] + side * 21, neck[1] + 5];
    const hip: Point = [waist[0] + side * 13, waist[1]];
    const kneeLift = Math.max(0, side * stride) ** 2;
    const armAngle = jump ? side * (0.06 + 2.61 * bend) : side * (0.38 + 0.38 * kneeLift);
    const forearmAngle = jump ? armAngle + side * 0.2 : side * (2.1 - 1.1 * kneeLift);
    const elbow = segment(shoulder, 34, armAngle);
    const hand = segment(elbow, 32, forearmAngle);
    const legAngle = side * (jump ? stanceAngle : 0.06 + 1.75 * kneeLift);
    const knee = segment(hip, 53, legAngle);
    const ankle = segment(knee, 53, jump ? legAngle : side * (0.02 - 0.55 * kneeLift));
    if (!jump) ankle[1] += lift * (1 - kneeLift);
    const foot: Point = [ankle[0] + side * 8, ankle[1] + 3];
    paths.push([shoulder, elbow, hand], [hip, knee, ankle, foot]);
  }
  paths.push([paths[1][0], neck, paths[3][0]], [paths[2][0], waist, paths[4][0]]);
  return paths;
}

function drawFigure(
  ctx: CanvasRenderingContext2D,
  exercise: Exercise['id'],
  phase: number,
  elapsed: number,
) {
  ctx.clearRect(0, 0, WIDTH, HEIGHT);
  ctx.save();
  ctx.translate(0, -STAGE_TOP);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  ctx.strokeStyle = '#008a4033';
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 5]);
  ctx.strokeRect(14, 42, 272, 238);
  ctx.setLineDash([]);

  const corners = [[14, 42, 1, 1], [286, 42, -1, 1], [14, 280, 1, -1], [286, 280, -1, -1]];
  ctx.strokeStyle = '#008a40';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (const [x, y, dx, dy] of corners) {
    ctx.moveTo(x + dx * 15, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + dy * 15);
  }
  ctx.stroke();

  const breath = (1 - Math.cos(elapsed * Math.PI / 900)) / 2;
  const radius = (exercise === 'push_up' ? 99 : 56) * (1 - 0.08 * Math.sin(Math.PI * phase) ** 2);
  ctx.save();
  ctx.strokeStyle = '#00c65e';
  ctx.shadowColor = '#00e86d';
  ctx.shadowBlur = 5 + 7 * breath;
  ctx.globalAlpha = 0.6 + 0.4 * breath;
  ctx.beginPath();
  ctx.ellipse(150, FLOOR + 6, radius, 5, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  const paths = poseFor(exercise, phase);
  ctx.beginPath();
  for (const [[x, y], ...points] of paths) {
    ctx.moveTo(x, y);
    for (const [px, py] of points) ctx.lineTo(px, py);
  }
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 11;
  ctx.stroke();
  ctx.strokeStyle = '#00c65e';
  ctx.lineWidth = 8;
  ctx.stroke();

  const head = paths[0][0];
  ctx.fillStyle = '#00c65e';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2;
  const glowingJoints = new Set<Point>(exercise === 'push_up'
    ? [paths[0][3], paths[0][4], paths[1][2]]
    : [paths[1][2], ...paths[2].slice(1, 3), paths[3][2], ...paths[4].slice(1, 3)]);
  for (const point of new Set(paths.flat())) {
    const glow = glowingJoints.has(point);
    ctx.fillStyle = glow ? '#b6ff69' : '#00c65e';
    ctx.shadowColor = '#00c65e';
    ctx.shadowBlur = glow ? 8 : 0;
    ctx.beginPath();
    ctx.arc(...point, point === head ? 13 : glow ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

export default function LandingDemo({ bossImage }: { bossImage: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const elapsedMs = useRef(0);
  const progress = useRef({ phase: 0, reps: 0 });
  const [exercise, setExercise] = useState<Exercise>(EXERCISES[0]);
  const [running, setRunning] = useState(
    () => typeof window === 'undefined' || !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const [reps, setReps] = useState(0);
  const [elapsedQuarterSeconds, setElapsedQuarterSeconds] = useState(0);
  const [showExercise, setShowExercise] = useState(false);
  const elapsedSeconds = Math.floor(elapsedQuarterSeconds / 4);
  const minutes = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0');
  const seconds = String(elapsedSeconds % 60).padStart(2, '0');
  const confidence = (99.15 + 0.65 * Math.sin(elapsedQuarterSeconds / 4)).toFixed(1);
  const status = !running ? '已暂停' : showExercise && elapsedQuarterSeconds < 5 ? exercise.name : '节奏稳住';
  const xp = reps * XP_PER_REP;
  const ko = reps === REPS_TO_DEFEAT;
  const hp = BOSS_HP - reps * DAMAGE_PER_REP;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(WIDTH * dpr);
    canvas.height = Math.round(HEIGHT * dpr);
    ctx.setTransform(canvas.width / WIDTH, 0, 0, canvas.height / HEIGHT, 0, 0);
    drawFigure(ctx, exercise.id, progress.current.phase, elapsedMs.current);
    if (!running) return;

    let last: number | undefined;
    const tick = (now: number) => {
      const current = progress.current;
      const elapsed = now - (last ?? now);
      last = now;
      const previousQuarter = Math.floor(elapsedMs.current / 250);
      elapsedMs.current += elapsed;
      const quarter = Math.floor(elapsedMs.current / 250);
      if (quarter !== previousQuarter) setElapsedQuarterSeconds(quarter);

      if (current.reps < REPS_TO_DEFEAT) {
        current.phase += Math.min(elapsed, 50) / exercise.duration;
        if (current.phase >= 1) {
          current.reps += 1;
          current.phase = current.reps === REPS_TO_DEFEAT ? 0 : current.phase - 1;
          setReps(current.reps);
        }
        drawFigure(ctx, exercise.id, current.phase, elapsedMs.current);
      }
      frame = requestAnimationFrame(tick);
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [exercise, running]);

  useEffect(() => {
    if (!ko || !running) return;
    const timer = window.setTimeout(() => {
      progress.current = { phase: 0, reps: 0 };
      setReps(0);
    }, 1400);
    return () => window.clearTimeout(timer);
  }, [ko, running]);

  const reset = () => {
    elapsedMs.current = 0;
    setElapsedQuarterSeconds(0);
    progress.current = { phase: 0, reps: 0 };
    setReps(0);
  };

  const switchExercise = (next: Exercise) => {
    if (next === exercise) return;
    reset();
    setExercise(next);
    setShowExercise(true);
  };

  const restart = () => {
    reset();
    setShowExercise(false);
    setRunning(true);
  };

  return (
    <div className="landing-demo" aria-label="AI 摄像头计数演示">
      <div className="landing-phone">
        <div className="landing-phone-screen">
          <div className="landing-demo-header">
            <span className={running ? 'landing-live is-live' : 'landing-live'}>LIVE</span>
            <span className="landing-phone-island" aria-hidden="true" />
            <span className="landing-demo-clock" aria-label="演示用时">{minutes}:{seconds}</span>
          </div>
          <div className="landing-demo-boss">
            <img src={bossImage} alt="" />
            <div className="landing-demo-boss-details">
              <div className="landing-demo-boss-title">
                <strong>熬夜魇狮</strong>
                <span>LV.1 BOSS</span>
              </div>
              <span className="landing-hp-label">HP {hp} / {BOSS_HP}</span>
              <div className="landing-hp-bar" aria-hidden="true">
                <i style={{ width: `${hp}%` }} />
                {reps > 0 && <span key={reps} className="landing-hp-flash" />}
              </div>
            </div>
          </div>
          <div className="landing-demo-score">
            <div className="landing-count">
              <span className="landing-count-num">{reps}</span>
              <span className="landing-count-label">次 · XP +{xp}</span>
              {ko && <span className="landing-ko" role="status">击败 熬夜魇狮！</span>}
            </div>
            <div className="landing-xp">
              <span>XP {xp} / {XP_GOAL}</span>
              <div className="landing-xp-bar" aria-hidden="true"><i style={{ width: `${xp / XP_GOAL * 100}%` }} /></div>
            </div>
            <p className="landing-xp-total">LV.7 训练者 · 累计 {xp} XP</p>
          </div>
          <div className="landing-phone-stage">
            <canvas ref={canvasRef} className="landing-phone-canvas" aria-label="骨骼追踪演示画面" />
            <span className="landing-pose-tag">POSE {confidence}%</span>
            <div className="landing-demo-feedback">
              <span className="landing-demo-status">{status}</span>
            </div>
          </div>
          <div className="landing-demo-controls">
            <div className="landing-demo-exercises" role="group" aria-label="切换动作">
              {EXERCISES.map((e) => (
                <button
                  key={e.id}
                  type="button"
                  className={e === exercise ? 'is-active' : ''}
                  onClick={() => switchExercise(e)}
                  aria-pressed={e === exercise}
                >
                  {e.name}
                </button>
              ))}
            </div>
            <div className="landing-demo-actions">
              <button type="button" onClick={() => setRunning((r) => !r)}>
                {running ? '暂停' : '继续'}
              </button>
              <button type="button" onClick={restart}>重新开始</button>
            </div>
          </div>
        </div>
      </div>
      <p className="landing-demo-note">画面为演示动画，真实计数用摄像头，在试训里就能玩。</p>
    </div>
  );
}
