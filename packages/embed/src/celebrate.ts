export interface CelebrateOptions {
  colors: readonly string[];
  intensity: number;
}

export interface Celebration {
  stop(): void;
  finished: Promise<void>;
}

interface Piece {
  x: number;
  y: number;
  vx: number;
  vy: number;
  w: number;
  h: number;
  rot: number;
  spin: number;
  flip: number;
  flipSpeed: number;
  sway: number;
  swaySpeed: number;
  swayAmp: number;
  drag: number;
  delay: number;
  age: number;
  ttl: number;
  front: string;
  back: string;
}

export const multicolor = ["#5b4cdb", "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#ec4899"];

export const sideBursts: CelebrateOptions = { colors: multicolor, intensity: 1.6 };

const gravity = 720;
const active = new WeakMap<HTMLElement, () => void>();

const random = (min: number, max: number) => min + Math.random() * (max - min);

export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function darken(color: string, amount: number): string {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (match === null) return color;
  const [r, g, b] = match
    .slice(1)
    .map((channel) => Math.round(Number.parseInt(channel, 16) * (1 - amount)));
  return `rgb(${r} ${g} ${b})`;
}

function spawn(width: number, height: number, options: CelebrateOptions): Piece[] {
  const intensity = Math.max(0.1, options.intensity);
  const colors = options.colors.length > 0 ? options.colors : ["#888888"];
  const scale = Math.min(1.4, Math.max(0.6, Math.sqrt((width * height) / (900 * 700))));
  const count = Math.round(70 * intensity * scale);
  const pieces: Piece[] = [];
  for (const side of [0, 1]) {
    for (let i = 0; i < count; i++) {
      const front = colors[Math.floor(Math.random() * colors.length)] ?? "#888888";
      const angle = ((side === 0 ? 60 : 120) + random(-32, 32)) * (Math.PI / 180);
      const speed = height * random(1.2, 2.4);
      pieces.push({
        x: side === 0 ? 0 : width,
        y: height * 0.78,
        vx: Math.cos(angle) * speed,
        vy: -Math.sin(angle) * speed,
        w: random(6, 10),
        h: random(9, 14),
        rot: random(0, Math.PI * 2),
        spin: random(-6, 6),
        flip: random(0, Math.PI * 2),
        flipSpeed: random(5, 11),
        sway: random(0, Math.PI * 2),
        swaySpeed: random(2, 5),
        swayAmp: random(10, 40),
        drag: random(2.2, 3.2),
        delay: random(0, 0.06),
        age: 0,
        ttl: random(2.2, 3),
        front,
        back: darken(front, 0.28),
      });
    }
  }
  return pieces;
}

function step(piece: Piece, dt: number) {
  piece.age += dt;
  const damping = Math.exp(-piece.drag * dt);
  piece.vx *= damping;
  piece.vy = piece.vy * damping + gravity * dt;
  piece.sway += piece.swaySpeed * dt;
  piece.x += piece.vx * dt + Math.cos(piece.sway) * piece.swayAmp * piece.swaySpeed * dt;
  piece.y += piece.vy * dt;
  piece.rot += piece.spin * dt;
  piece.flip += piece.flipSpeed * dt;
}

function draw(context: CanvasRenderingContext2D, piece: Piece, dpr: number) {
  context.globalAlpha = Math.max(0, Math.min(1, (piece.ttl - piece.age) / 0.5, piece.age / 0.08));
  const flip = Math.cos(piece.flip);
  const cos = Math.cos(piece.rot);
  const sin = Math.sin(piece.rot);
  context.setTransform(
    dpr * cos,
    dpr * sin,
    -dpr * sin * flip,
    dpr * cos * flip,
    dpr * piece.x,
    dpr * piece.y,
  );
  context.fillStyle = flip >= 0 ? piece.front : piece.back;
  context.fillRect(-piece.w / 2, -piece.h / 2, piece.w, piece.h);
}

export function celebrate(target: HTMLElement, options: CelebrateOptions): Celebration {
  active.get(target)?.();
  if (prefersReducedMotion()) return { stop() {}, finished: Promise.resolve() };

  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (context === null) return { stop() {}, finished: Promise.resolve() };
  const page = target === document.body || target === document.documentElement;
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = `position:${page ? "fixed" : "absolute"};inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483646`;
  target.append(canvas);

  let resolve = () => {};
  const finished = new Promise<void>((done) => {
    resolve = done;
  });
  let width = 0;
  let height = 0;
  let dpr = 1;
  const measure = () => {
    const box = canvas.getBoundingClientRect();
    dpr = Math.min(2, window.devicePixelRatio || 1);
    width = box.width;
    height = box.height;
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(canvas);

  let pieces = spawn(width, height, options);
  let frame = 0;
  let last = performance.now();
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    canvas.remove();
    if (active.get(target) === stop) active.delete(target);
    resolve();
  };
  active.set(target, stop);

  const tick = (now: number) => {
    const dt = Math.max(0, Math.min(1 / 30, (now - last) / 1000));
    last = now;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    pieces = pieces.filter((piece) => {
      if (piece.delay > 0) {
        piece.delay -= dt;
        return true;
      }
      step(piece, dt);
      if (piece.age >= piece.ttl || piece.y > height + 240) return false;
      draw(context, piece, dpr);
      return true;
    });
    context.globalAlpha = 1;
    if (pieces.length === 0) stop();
    else frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);

  return { stop, finished };
}
