const figure = document.querySelector('.twincast');
const canvas = figure.querySelector('canvas');
const ctx = canvas.getContext('2d');

if (ctx) mount();

function mount() {
  const button = figure.querySelector('.motion-toggle');
  const root = document.documentElement;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const tau = Math.PI * 2;
  const strands = 23;
  const samples = 100;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const ease = (value) => value * value * (3 - 2 * value);

  let width = 0;
  let height = 0;
  let scale = 1;
  let palette;
  let field;
  let visible = false;
  let calm = reduced.matches;
  let paused = false;
  let frame = 0;
  let lastTime = 0;
  let elapsed = 2.4;
  let influence = 0;
  const goal = { x: .5, y: .5, influence: 0 };
  const pointer = { x: .5, y: .5 };

  function line(points, color, weight = 1, opacity = 1) {
    ctx.beginPath();
    points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.globalAlpha = opacity;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  function dot(x, y, radius, color, opacity = 1) {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, tau);
    ctx.fillStyle = color;
    ctx.globalAlpha = opacity;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  function cross(x, y, radius, color, opacity) {
    line([[x - radius, y], [x + radius, y]], color, 1, opacity);
    line([[x, y - radius], [x, y + radius]], color, 1, opacity);
  }

  // Cache the engraved field. Only the two ribbons and their markers change each frame.
  function drawField() {
    if (!width || !height || !palette) return;
    field = document.createElement('canvas');
    field.width = canvas.width;
    field.height = canvas.height;
    const plate = field.getContext('2d');
    plate.scale(scale, scale);

    const wash = plate.createRadialGradient(width * .53, height * .48, 0,
      width * .53, height * .48, width * .61);
    wash.addColorStop(0, palette.wash);
    wash.addColorStop(1, 'transparent');
    plate.fillStyle = wash;
    plate.fillRect(0, 0, width, height);

    const grid = width < 500 ? 16 : 22;
    plate.fillStyle = palette.ink;
    for (let x = (width % grid) / 2; x < width; x += grid) {
      for (let y = (height % grid) / 2; y < height; y += grid) {
        const distance = Math.hypot((x / width - .5) * 1.4, y / height - .5);
        plate.globalAlpha = .23 - distance * .19;
        plate.fillRect(x, y, 1, 1);
      }
    }

    plate.globalAlpha = .23;
    plate.strokeStyle = palette.ink;
    plate.lineWidth = 1;
    plate.setLineDash([2, 5]);
    plate.beginPath();
    plate.moveTo(0, height / 2);
    plate.lineTo(width, height / 2);
    for (const x of [.09, .47, .87]) {
      plate.moveTo(width * x, height * .05);
      plate.lineTo(width * x, height * .95);
    }
    plate.stroke();

    plate.setLineDash([]);
    for (const x of [.09, .87]) {
      for (const y of [.09, .91]) {
        const tx = width * x;
        const ty = height * y;
        plate.beginPath();
        plate.moveTo(tx - 5, ty);
        plate.lineTo(tx + 5, ty);
        plate.moveTo(tx, ty - 5);
        plate.lineTo(tx, ty + 5);
        plate.stroke();
      }
    }
  }

  function updatePalette() {
    const dark = root.dataset.theme === 'dark' || (!root.dataset.theme && systemDark.matches);
    const tokens = getComputedStyle(root);
    const color = (name) => tokens.getPropertyValue('--color-' + name).trim();
    palette = {
      ink: color(dark ? 'dark-text' : 'ink'),
      paper: color(dark ? 'dark-canvas' : 'canvas'),
      blue: color(dark ? 'dark-primary' : 'primary'),
      onBlue: color(dark ? 'dark-on-primary' : 'on-primary'),
      slate: dark ? '#9aaed1' : '#385275',
      wash: dark ? 'rgba(77, 141, 255, .13)' : 'rgba(5, 98, 239, .085)',
    };
    drawField();
    draw();
  }

  function resize() {
    const box = canvas.getBoundingClientRect();
    width = box.width;
    height = box.height;
    scale = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    drawField();
    draw();
  }

  // A shared start and end keep both ribbons aligned. Only the middle opens
  // into separate sandboxes, with the filaments turning through each ribbon.
  function strand(t, lane, side, time) {
    const arch = Math.sin(Math.PI * t) ** 1.65;
    const x = .15 + .63 * t;
    const near = Math.exp(-((x - pointer.x) ** 2) * 42);
    const bend = (pointer.y - .5) * near * arch * influence * height * .19;
    const twist = Math.cos(t * tau * 1.15 - side * .7 + time * .24);
    const weave = Math.sin(t * tau * 1.9 + lane * 2.7 + side + time * .31);
    const offset = (lane * twist * .75 + weave * .19) * Math.min(height * .14, width * .084);
    const rise = side * height * .232 * (1 + side * .14 * Math.sin(t * tau));
    return [width * x, height * .5 + arch * (rise + offset) + bend];
  }

  function ribbon(side, color, time, progress) {
    const mobile = width < 500;
    const count = mobile ? 17 : strands;
    for (let i = 0; i < count; i += 1) {
      const lane = i / (count - 1) * 2 - 1;
      const points = [];
      for (let j = 0; j <= samples; j += 1) {
        points.push(strand(j / samples, lane, side, time));
      }
      const guide = i === 0 || i === count - 1 || i === (count - 1) / 2;
      line(points, color, guide ? 1.15 : .7, guide ? .78 : .29 + .23 * (1 - Math.abs(lane)));
    }

    for (let i = 0; i < 13; i += 1) {
      const t = .16 + i * .058;
      const [x, y] = strand(t, Math.sin(i * 5.1) * .85, side, time);
      dot(x, y, i % 4 === 0 ? 2 : 1.1, color, .45 + (i % 3) * .16);
    }

    // Each run carries the same impulse, with a bright head and a short tail.
    const tip = clamp(progress, 0, 1);
    const tail = Math.max(0, tip - .17);
    if (tip <= 0 || tip >= 1) return;
    for (const lane of [-.65, 0, .65]) {
      const points = Array.from({ length: 19 }, (_, i) =>
        strand(tail + (tip - tail) * i / 18, lane, side, time));
      line(points, color, lane === 0 ? 2.5 : 1.3, lane === 0 ? .9 : .64);
    }
    const [x, y] = strand(tip, 0, side, time);
    dot(x, y, mobile ? 3 : 4, palette.paper);
    dot(x, y, mobile ? 1.8 : 2.5, color);
  }

  function diamond(x, y, radius, color, opacity = 1, fill = false) {
    const points = [[x, y - radius], [x + radius, y], [x, y + radius], [x - radius, y], [x, y - radius]];
    line(points, color, 1, opacity);
    if (fill) {
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  function nodes(time, cycle) {
    const y = height / 2;
    const commit = width * .09;
    const fork = width * .15;
    const join = width * .78;
    const proof = width * .87;
    const size = clamp(width * .043, 13, 35);

    line([[0, y], [fork, y]], palette.blue, 1.3, .64);
    line([[join, y], [width, y]], palette.blue, 1.3, .64);
    dot(fork, y, 2.8, palette.blue);
    dot(join, y, 2.8, palette.blue);
    dot(commit, y, size * .57, palette.paper);
    dot(commit, y, size * .38, palette.blue, .18);
    diamond(commit, y, size * .53, palette.blue, .87);
    diamond(commit, y, size * .24, palette.blue, 1, true);

    // Registration rings and the blue seal are the common proof destination.
    const stamp = Math.exp(-((cycle - .78) ** 2) * 195);
    dot(proof, y, size * 1.63, palette.paper);
    cross(proof, y, size * 1.73, palette.blue, .4);
    for (const radius of [1.32, 1.58]) {
      ctx.beginPath();
      ctx.arc(proof, y, size * radius, 0, tau);
      ctx.strokeStyle = palette.blue;
      ctx.globalAlpha = .24 + stamp * .27;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    diamond(proof, y, size * 1.04, palette.blue, .65);
    diamond(proof, y, size * .80, palette.blue, 1, true);
    line([[proof - size * .26, y], [proof - size * .075, y + size * .18],
      [proof + size * .28, y - size * .21]], palette.onBlue, Math.max(1.6, size * .075));

    if (cycle < .14) {
      const x = commit + (fork - commit) * ease(cycle / .14);
      dot(x, y, 3.2, palette.blue);
    }
    if (stamp > .55 && time > 0) {
      const radius = size * (1.55 + clamp((cycle - .71) * 5, 0, .5));
      diamond(proof, y, radius, palette.blue, stamp * .31);
    }
  }

  function draw() {
    if (!field) return;
    const time = calm ? 0 : elapsed;
    const cycle = time / 6 % 1;
    const progress = (delay) => ease(clamp((cycle - delay) / .56, 0, 1));
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(field, 0, 0, width, height);
    ribbon(-1, palette.blue, time, calm ? .43 : progress(.14));
    ribbon(1, palette.slate, time, calm ? .49 : progress(.19));
    nodes(time, calm ? 1 : cycle);
  }

  function tick(now) {
    const delta = lastTime ? Math.min((now - lastTime) / 1000, .05) : 0;
    lastTime = now;
    elapsed += delta;
    const follow = 1 - Math.exp(-delta * 9);
    pointer.x += (goal.x - pointer.x) * follow;
    pointer.y += (goal.y - pointer.y) * follow;
    influence += (goal.influence - influence) * follow;
    draw();
    frame = requestAnimationFrame(tick);
  }

  function syncMotion() {
    const active = visible && !document.hidden && !paused && !calm;
    if (active && !frame) frame = requestAnimationFrame(tick);
    if (!active && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
      lastTime = 0;
    }
  }

  function updateControl() {
    const label = paused ? 'Play animation' : 'Pause animation';
    button.hidden = calm;
    button.toggleAttribute('data-paused', paused);
    button.setAttribute('aria-label', label);
    button.title = label;
    if (calm) influence = 0;
    syncMotion();
    draw();
  }

  canvas.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    const box = canvas.getBoundingClientRect();
    goal.x = (event.clientX - box.left) / box.width;
    goal.y = (event.clientY - box.top) / box.height;
    goal.influence = 1;
  });
  canvas.addEventListener('pointerleave', () => { goal.influence = 0; });
  button.addEventListener('click', () => {
    paused = !paused;
    updateControl();
  });
  reduced.addEventListener('change', (event) => {
    calm = event.matches;
    updateControl();
  });
  systemDark.addEventListener('change', updatePalette);
  document.addEventListener('visibilitychange', syncMotion);
  new MutationObserver(updatePalette).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncMotion();
  }).observe(canvas);

  updatePalette();
  updateControl();
}
