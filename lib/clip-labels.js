import fs from 'fs/promises';

// Seven rows a glyph, top first, each a base-32 digit whose highest bit is the left pixel
const FONT = Object.fromEntries(Object.entries({
  A: 'ehhvhhh', B: 'uhhuhhu', C: 'fgggggf', D: 'uhhhhhu', E: 'vgguggv', F: 'vgguggg', G: 'fggjhhf', H: 'hhhvhhh', I: 's88888s',
  J: '72222ic', K: 'hikokih', L: 'ggggggv', M: 'hrllhhh', N: 'hppljjh', O: 'ehhhhhe', P: 'uhhuggg', Q: 'ehhhlid', R: 'uhhukih',
  S: 'fgge11u', T: 'v444444', U: 'hhhhhhe', V: 'hhhhha4', W: 'hhhllrh', X: 'hha4ahh', Y: 'hha4444', Z: 'v1248gv',
  0: 'ehjlphe', 1: '8o8888s', 2: 'eh1248v', 3: 'u11e11u', 4: '26aiv22', 5: 'vgu11he', 6: '68guhhe', 7: 'v124888', 8: 'ehhehhe', 9: 'ehhf12c',
  '-': '000s000', _: '000000v', '+': '044v440', '.': '000000g', ',': '000008g', ':': '00g0g00', '/': '11248gg', '\'': 'gg00000', '&': 'cik8lid',
  '(': '8ggggg8', ')': 'g88888g', '[': 'ogggggo', ']': 'o88888o', '!': 'ggggg0g', '?': 'eh12404', '#': 'aavavaa',
  '%': 'op248j3', '=': '00v0v00', '"': 'kk00000', '<': '248g842', '>': 'g84248g', '*': '04lel40', '{': '488g884', '}': 'g88488g',
}).map(([char, digits]) => {
  const rows = [...digits].map((digit) => parseInt(digit, 32));
  const ink = rows.reduce((all, row) => all | row);
  return [char, { rows, width: 5 - Math.log2(ink & -ink) }];
}));
const BLANK = { rows: [], width: 3 };
const LIGHT = [250, 250, 240];
const DARK = [20, 20, 24];
const AMBER = [255, 180, 40];
const CAP_HEIGHT = 13;
const PLATE_HEIGHT = 9;
const GAP = 3;
const REFERENCE = /(?<=^|[[,:]")([A-Za-z_][A-Za-z0-9_`]*)#-?[0-9]+(?=$|"[\],}])/g;

const wideOf = (text) => [...text].reduce((total, char) => total + (FONT[char] ?? BLANK).width + 1, 5);

function flow(labels, y, across, pitch) {
  let x = GAP;
  for (const label of labels) {
    if (x > GAP && x + label.wide > across) {
      x = GAP;
      y += pitch;
    }
    Object.assign(label, { x, y });
    x += label.wide + GAP;
  }
  return labels.length > 0 ? y + pitch : y;
}

export function drawLabels({ framesPath, sidecar, events, settings, player }) {
  const { rate, box, screen, scale, show } = settings;
  const [[header, ...rows], [eventHeader, ...calls]] = [sidecar, events].map((text) => text.split('\n').filter((line) => line !== '').map((line) => line.split('\t')));
  const cells = show.includes('keys') ? rows.map((row) => row[header.indexOf('keys')]) : [];
  const keys = new Map();
  cells.forEach((cell, frame) => {
    if (cell === '?') return;
    for (const item of cell ? cell.split(',') : []) {
      if (!keys.has(item)) {
        const [, other, label] = /^(?:(\d+):)?(.*)$/.exec(item);
        const text = (label === 'highfive' ? 'high five' : label.slice(label.indexOf('/') + 1).replace(/ key$/i, '')).toUpperCase();
        keys.set(item, { player: Number(other ?? player), text, wide: wideOf(text), presses: [], lit: new Set() });
      }
      const { presses } = keys.get(item);
      if (presses.at(-1)?.end === frame) presses.at(-1).end++;
      else presses.push({ start: frame, end: frame + 1 });
    }
  });
  for (const { presses, lit } of keys.values()) {
    presses.forEach(({ start, end }, i) => {
      const until = Math.max(end, Math.min(start + Math.ceil(rate / 3), (presses[i + 1]?.start ?? Infinity) - 2));
      for (let frame = start; frame < until; frame++) lit.add(frame);
    });
  }

  const players = [...new Set([...keys.values()].map((key) => key.player))].sort((a, b) => (b === player) - (a === player) || a - b);
  const numbered = players.some((who) => who !== player);
  const room = Math.max(128, ...[...keys.values()].map(({ text }) => text.length * 6 + 5 + 2 * GAP));
  const outWidth = settings.width * scale;
  const outHeight = settings.height * scale;
  const dot = scale * (screen ? Math.ceil(settings.width / 512) : settings.width / box[0]);
  let unit = screen ? dot : Math.min(dot, Math.max(1, Math.floor(outWidth / room)));
  // The game's HUD fills the bottom seventh of the screen
  const bottom = screen ? Math.ceil(outHeight * 0.15 / unit) : GAP;

  const values = show.filter((entry) => typeof entry === 'string' && entry !== 'keys').map((column) => {
    const name = column.replaceAll('_', ' ').toUpperCase();
    const texts = rows.map((row) => {
      const cell = row[header.indexOf(column)];
      if (cell === '') return `${name} NONE`;
      if (cell === 'true' || cell === 'false') return `${name} ${cell === 'true' ? 'YES' : 'NO'}`;
      if (cell.startsWith('!')) return `${name} ?`;
      return `${name} ${(Number.isNaN(Number(cell)) ? cell.replace(REFERENCE, '$1').slice(0, 24) : String(Number(Number(cell).toFixed(2)))).toUpperCase()}`;
    });
    return { texts, wide: Math.max(...texts.map(wideOf)), ink: LIGHT, face: DARK };
  });
  const lights = show.filter((entry) => typeof entry === 'object').map(({ event, text }) => {
    const texts = Array(settings.frames).fill('');
    for (const call of calls) {
      const start = Number(call[eventHeader.indexOf('frame')]);
      if (call[eventHeader.indexOf('method')] === event) texts.fill(text.toUpperCase(), start, start + rate);
    }
    return { texts, wide: wideOf(text.toUpperCase()), ink: DARK, face: AMBER };
  });
  const plates = [...values, ...lights];
  let size = screen ? dot : Math.min(dot, Math.max(1, Math.floor(outWidth / 128)));
  for (;;) {
    const across = outWidth / size;
    const up = outHeight / size;
    flow(lights, flow(values, Math.floor(up) - GAP - PLATE_HEIGHT, across, -PLATE_HEIGHT - 1), across, -PLATE_HEIGHT - 1);
    if (size === 1 || plates.every(({ x, y, wide }) => x + wide <= across && y >= up * 0.75)) break;
    size -= screen && size > scale ? scale : 1;
  }
  const enlarged = unit % scale === 0 && size % scale === 0 ? 1 : scale;
  [unit, size] = [unit * enlarged / scale, size * enlarged / scale];
  const width = settings.width * enlarged;
  const height = settings.height * enlarged;

  async function* draw() {
    const handle = await fs.open(framesPath);
    try {
      for (let frame = 0; frame < settings.frames; frame++) {
        const raw = Buffer.alloc(settings.width * settings.height * 3);
        await handle.read(raw, 0, raw.length, frame * raw.length);
        let image = raw;
        if (enlarged > 1) {
          image = Buffer.alloc(width * height * 3);
          const stride = width * 3;
          for (let row = 0, from = 0; row < height; row += enlarged) {
            for (let at = row * stride; at < (row + 1) * stride; from += 3) {
              for (let copy = 0; copy < enlarged; copy++) {
                image[at++] = raw[from];
                image[at++] = raw[from + 1];
                image[at++] = raw[from + 2];
              }
            }
            for (let copy = 1; copy < enlarged; copy++) image.copy(image, (row + copy) * stride, row * stride, (row + 1) * stride);
          }
        }

        const labels = plates.filter(({ texts }) => texts[frame]).map((plate) => ({ ...plate, text: plate.texts[frame], plate: true }));
        flow(labels.slice(values.length), lights[0]?.y, width / size, -PLATE_HEIGHT - 1);
        let y = bottom;
        for (const who of players) {
          const row = [...keys.values()].filter((key) => key.player === who && key.lit.has(frame));
          if (numbered) row.unshift({ text: String(who + 1), wide: wideOf(String(who + 1)), ink: LIGHT, face: DARK });
          y = flow(row, y, width / unit, CAP_HEIGHT + GAP);
          labels.push(...row);
        }
        for (const { text, wide, x, y: base, ink = DARK, face = LIGHT, plate } of labels) {
          const dot = plate ? size : unit;
          const fill = (left, low, across, up, [red, green, blue]) => {
            const right = Math.min((left + across) * dot, width);
            for (let row = low * dot; row < Math.min((low + up) * dot, height); row++) {
              for (let at = (row * width + left * dot) * 3; at < (row * width + right) * 3;) {
                image[at++] = red;
                image[at++] = green;
                image[at++] = blue;
              }
            }
          };
          if (plate) fill(x, base, wide, PLATE_HEIGHT, face);
          else {
            fill(x + 1, base, wide - 2, CAP_HEIGHT, DARK);
            fill(x, base + 1, wide, CAP_HEIGHT - 2, DARK);
            fill(x + 1, base + 2, wide - 2, CAP_HEIGHT - 3, face);
          }
          let left = x + 3;
          for (const char of text) {
            const glyph = FONT[char] ?? BLANK;
            for (const [down, bits] of glyph.rows.entries()) {
              for (let column = 0; column < glyph.width; column++) if (bits & (16 >> column)) fill(left + column, base + (plate ? 7 : 9) - down, 1, 1, ink);
            }
            left += glyph.width + 1;
          }
        }
        yield image;
      }
    } finally {
      await handle.close();
    }
  }
  return {
    settings: { ...settings, width, height, scale: scale / enlarged },
    frames: draw(),
    unread: cells.includes('?') ? "the clip shows no keys, since the game's key states could not be read" : null,
  };
}
