const canvas = document.querySelector('#hero-canvas');
const context = canvas.getContext('2d', { alpha: false });

if (context) {
  mountStage(context);
}

function mountStage(context) {
  const hero = canvas.closest('.hero');
  const backdrop = document.createElement('canvas');
  const hall = backdrop.getContext('2d', { alpha: false });
  const control = hero.querySelector('.motion-toggle');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const grit = makeGrain();
  let scene;
  let streams;
  let frame = 0;
  let previousTime;
  let elapsed = 2.4;
  let visible = true;
  let paused = false;

  function resize() {
    const { width, height } = canvas.getBoundingClientRect();
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const narrow = width < 761;
    scene = {
      width, height,
      x: width * (narrow ? 0.51 : 0.60),
      y: height * (narrow ? 0.34 : 0.40),
      span: width * (narrow ? 0.89 : 0.67),
      depth: height * (narrow ? 0.46 : 0.57),
    };
    backdrop.width = canvas.width = Math.max(1, Math.round(width * dpr));
    backdrop.height = canvas.height = Math.max(1, Math.round(height * dpr));
    hall.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    streams = createStreams(context, scene);
    drawHall(hall, scene, grit);
    draw();
  }

  function draw() {
    const { width, height, x, y } = scene;
    context.drawImage(backdrop, 0, 0, width, height);
    context.save();
    context.globalCompositeOperation = 'screen';

    for (const { path, points, light, lane, reflection } of streams) {
      context.strokeStyle = light;
      context.globalAlpha = 0.12;
      context.lineWidth = lane === 0 ? 21 : 4;
      context.stroke(path);
      context.globalAlpha = lane === 0 ? 0.94 : 0.53;
      context.lineWidth = lane === 0 ? 2 : 0.85;
      context.stroke(path);

      if (lane === 0) {
        context.globalAlpha = 0.15;
        context.lineWidth = 9;
        context.stroke(reflection);
      }

      context.globalAlpha = 1;
      for (let pulse = 0; pulse < 3; pulse += 1) {
        const phase = ((elapsed * (0.105 + pulse * 0.016)) + pulse / 3 + lane * 0.07 + (points[3].x < x ? 0.24 : 0.63)) % 1;
        const spark = atCurve(points, phase);
        const intensity = Math.sin(phase * Math.PI) * (lane === 0 ? 0.93 : 0.56);
        const radius = 4 + phase * 7;

        aura(context, spark.x, spark.y, radius, [
          [0, `rgba(234, 246, 255, ${intensity})`],
          [0.2, `rgba(94, 172, 255, ${intensity * 0.67})`],
          [1, 'transparent'],
        ]);
      }
    }

    aura(context, x, y, 24 + Math.sin(elapsed * 2.2) * 2.5, [
      [0, '#f4fbff'], [0.09, '#cfe9ff'], [0.24, '#4d8dff'], [1, 'transparent'],
    ]);
    context.restore();
  }

  function tick(now) {
    if (previousTime !== undefined) elapsed += (now - previousTime) / 1000;
    previousTime = now;
    draw();
    frame = requestAnimationFrame(tick);
  }

  function syncMotion() {
    const running = visible && !document.hidden && !paused && !motion.matches;
    if (running && !frame) frame = requestAnimationFrame(tick);
    if (!running && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
      previousTime = undefined;
    }
    control.hidden = motion.matches;
  }

  control.setAttribute('aria-pressed', 'false');
  control.addEventListener('click', () => {
    paused = !paused;
    control.setAttribute('aria-pressed', String(paused));
    control.title = paused ? 'Resume hero animation' : 'Pause hero animation';
    syncMotion();
  });

  resize();
  new ResizeObserver(resize).observe(hero);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncMotion();
  }).observe(hero);
  document.addEventListener('visibilitychange', syncMotion);
  motion.addEventListener('change', syncMotion);
  syncMotion();
}

function makeGrain() {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 96;
  const brush = tile.getContext('2d');
  const grain = brush.createImageData(tile.width, tile.height);
  let seed = 41;

  for (let pixel = 0; pixel < grain.data.length; pixel += 4) {
    seed = (seed * 16807) % 2147483647;
    const shade = seed % 256;
    grain.data.set([shade, shade, shade, 255], pixel);
  }

  brush.putImageData(grain, 0, 0);
  return tile;
}

function gradient(brush, from, to, stops) {
  const paint = brush.createLinearGradient(from.x, from.y, to.x, to.y);
  for (const [position, color] of stops) paint.addColorStop(position, color);
  return paint;
}

function aura(brush, x, y, radius, stops) {
  const paint = brush.createRadialGradient(x, y, 0, x, y, radius);
  for (const [position, color] of stops) paint.addColorStop(position, color);
  brush.fillStyle = paint;
  brush.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

function trace(brush, points, paint, width) {
  const [first, ...rest] = points;
  brush.beginPath();
  brush.moveTo(first.x, first.y);
  for (const point of rest) brush.lineTo(point.x, point.y);

  if (width) {
    brush.strokeStyle = paint;
    brush.lineWidth = width;
    brush.stroke();
  } else {
    brush.fillStyle = paint;
    brush.fill();
  }
}

function drawHall(brush, { width, height, x, y, span, depth }, grit) {
  const project = (across, elevation, scale) => ({
    x: x + across * scale * span,
    y: y + elevation * scale * depth,
  });

  brush.fillStyle = '#090e19';
  brush.fillRect(0, 0, width, height);

  brush.fillStyle = gradient(brush, { x, y }, { x, y: height }, [
    [0, '#14243b'], [0.29, '#101e34'], [0.70, '#080f1c'], [1, '#101e35'],
  ]);
  brush.fillRect(0, y, width, height - y);
  aura(brush, x, y, Math.max(width * 0.37, height * 0.28), [
    [0, '#527db0'], [0.13, '#2b4c7a'], [0.55, '#111e33'], [1, 'transparent'],
  ]);

  // Seams in the ceiling and floor all meet at the same vanishing point.
  const ceiling = gradient(brush, { x, y }, { x, y: 0 }, [
    [0, '#23344d'], [0.33, '#162840'], [1, '#0b1322'],
  ]);
  for (let seam = -6; seam <= 6; seam += 1) {
    const lane = seam / 4;
    trace(brush, [project(lane, -0.91, 0), project(lane, -0.91, 1.7)], ceiling, 1);
    trace(brush, [project(lane, 0.92, 0), project(lane, 0.92, 1.7)], '#20344f', 1);
  }

  // Draw the steel frames back to front so each blade occludes the next.
  for (let index = 0; index < 17; index += 1) {
    const distance = 0.067 * 1.205 ** index;
    const front = distance * 1.046;
    const left = project(-0.77, -0.91, front);
    const right = project(0.77, -0.91, front);
    trace(brush, [left, right, project(0.77, -0.83, distance), project(-0.77, -0.83, distance)], ceiling);
    trace(brush, [project(-0.77, 0.92, front), project(0.77, 0.92, front)], '#2a4060', 0.65);

    for (const side of [-1, 1]) {
      const inside = side * 0.77;
      const outside = side * 1.52;
      const top = project(inside, -0.91, front);
      const foot = project(inside, 0.92, front);
      const backTop = project(inside, -0.91, distance);
      const backFoot = project(inside, 0.92, distance);
      const end = project(outside, -1.02, front);
      const endFoot = project(outside, 0.92, front);

      trace(brush, [top, end, endFoot, foot], gradient(brush, top, endFoot, [
        [0, '#131f34'], [0.34, '#1a2941'], [0.72, '#0c1628'], [1, '#070c16'],
      ]));
      trace(brush, [backTop, top, foot, backFoot], gradient(brush, top, foot, [
        [0, '#10192a'], [0.36, '#344e71'], [0.66, '#233e62'], [1, '#4a78b6'],
      ]));
      trace(brush, [top, foot], gradient(brush, top, foot, [
        [0, '#1a293d'], [0.42, '#5b7ba5'], [0.7, '#324a70'], [1, '#78aeef'],
      ]), Math.min(1.7, 0.6 + distance));
      trace(brush, [foot, endFoot], '#2c466c', 0.9);

      const mirror = { x: top.x, y: foot.y + (foot.y - top.y) * 0.42 };
      trace(brush, [foot, mirror], gradient(brush, foot, mirror, [
        [0, '#315580'], [1, 'transparent'],
      ]), 1.6);
    }
  }

  brush.globalCompositeOperation = 'screen';
  aura(brush, x, y + height * 0.055, height * 0.31, [
    [0, 'rgba(95, 159, 237, 0.29)'], [0.46, 'rgba(44, 95, 179, 0.12)'], [1, 'transparent'],
  ]);
  brush.globalCompositeOperation = 'soft-light';
  brush.globalAlpha = 0.17;
  brush.fillStyle = brush.createPattern(grit, 'repeat');
  brush.fillRect(0, 0, width, height);
  brush.globalAlpha = 1;
  brush.globalCompositeOperation = 'source-over';
}

function createStreams(brush, { width, height, x, y }) {
  const streams = [];
  for (const side of [-1, 1]) {
    const edge = side === -1 ? -width * 0.11 : width * 1.12;
    const reach = edge - x;

    for (const lane of [-1, 0, 1]) {
      const points = [
        { x, y },
        { x: x + reach * 0.22, y: y - 2 + lane * 2 },
        { x: x + reach * 0.51, y: height * (0.73 + lane * 0.042) },
        { x: edge, y: height * (0.84 + lane * 0.06) },
      ];
      const color = side === -1 ? '#618fff' : '#679fff';
      streams.push({
        lane,
        points,
        path: curvePath(points),
        reflection: curvePath(points.map((point, index) => ({ x: point.x, y: point.y + index * 6 }))),
        light: gradient(brush, points[0], points[3], [
          [0, '#e4f2ff'], [0.24, '#98caff'], [0.62, color], [1, '#233780'],
        ]),
      });
    }
  }
  return streams;
}

function curvePath([start, from, to, end]) {
  const path = new Path2D();
  path.moveTo(start.x, start.y);
  path.bezierCurveTo(from.x, from.y, to.x, to.y, end.x, end.y);
  return path;
}

function atCurve([a, b, c, d], step) {
  const reverse = 1 - step;
  const wa = reverse ** 3;
  const wb = 3 * reverse ** 2 * step;
  const wc = 3 * reverse * step ** 2;
  const wd = step ** 3;
  return {
    x: wa * a.x + wb * b.x + wc * c.x + wd * d.x,
    y: wa * a.y + wb * b.y + wc * c.y + wd * d.y,
  };
}
