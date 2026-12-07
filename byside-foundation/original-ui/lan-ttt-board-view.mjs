import { LAN_CELL_MM } from './lan-ttt-vision.mjs';

// The detector samples from 6 mm inside each cell. The field color, trial marks
// and physical-stone rings match the calibrated rendering.
const field = '<rect width="180" height="180" rx="1" fill="#55574a"/>';
const grid = 'M60 0v180 M120 0v180 M0 60h180 M0 120h180';
const trialFrame = `<path d="${grid}" stroke="#fdf4d1" stroke-width="1.1"/>
  <rect x=".7" y=".7" width="178.6" height="178.6" fill="none" stroke="#fff4cc" stroke-width="1.4"/>`;
const framedGrid = `<path d="${grid}" stroke="#424a37" stroke-width="3"/>
  <path d="${grid}" stroke="#c6d2a4" stroke-width="1.1"/>
  <rect x=".8" y=".8" width="178.4" height="178.4" rx="3" fill="none" stroke="#dce3b8" stroke-width="1.35"/>
  <rect x="3" y="3" width="174" height="174" rx="2" fill="none" stroke="#a7b384" stroke-width=".45"/>
  <g fill="#dce3b8">
    <path d="M60 58.5l1.5 1.5-1.5 1.5-1.5-1.5z M120 58.5l1.5 1.5-1.5 1.5-1.5-1.5z
      M60 118.5l1.5 1.5-1.5 1.5-1.5-1.5z M120 118.5l1.5 1.5-1.5 1.5-1.5-1.5z"/>
    <path d="M80 3q4-3.7 9 .3-4 3.1-9-.3 M100 3q-4-3.7-9 .3 4 3.1 9-.3
      M80 177q4-3.7 9 .3-4 3.1-9-.3 M100 177q-4-3.7-9 .3 4 3.1 9-.3"/>
  </g>`;
const edgeHighlight = '<rect x="2" y="2" width="56" height="56" fill="none" stroke="#fff8ad" stroke-width="1.8"/>';

export function boardMarkup(room, inspection, trial) {
  const snapshot = trial ? null : room?.snapshot;
  const board = snapshot?.game.board || new Array(9).fill(0);
  const last = snapshot?.game.moves.at(-1)?.index;
  const winners = snapshot?.game.winningLine || [];
  return field + (trial ? trialFrame : framedGrid) + board.map((value, index) => {
    const x = LAN_CELL_MM * (index % 3), y = LAN_CELL_MM * Math.floor(index / 3);
    const winning = winners.includes(index);
    const highlighted = last === index || winning || trial && inspection?.cells?.[index]?.kind === 'stone';
    const localStone = value === room?.seat && snapshot?.physicalCells.includes(index);
    const label = trial
      ? `<text x="3" y="5" fill="#fffde5" font-size="3.4">${index + 1}</text>`
      : `<text x="6.8" y="4.9" fill="#e7eaca" font-size="3.3" font-weight="600">${index + 1}</text>`;
    let mark = '';
    if (localStone || trial && highlighted) {
      mark = `<circle cx="30" cy="30" r="23" fill="none" stroke="${highlighted ? '#fff8ad' : '#f9ffe9'}" stroke-width="1.1"/>`;
    } else if (value) {
      const color = value === 1 ? '#e2f2be' : '#ffdda0';
      const tile = highlighted
        ? `<rect x="5.5" y="5.5" width="49" height="49" rx="6" fill="${value === 1 ? '#495740' : '#67543a'}"
          stroke="${color}" stroke-width="${winning ? 1.5 : 0.7}"/>`
        : '';
      const symbol = value === 1 ? '<path d="M19 19l22 22M41 19 19 41"/>' : '<circle cx="30" cy="30" r="14"/>';
      mark = `${tile}<g fill="none" stroke="${color}" stroke-width="4.2" stroke-linecap="round">${symbol}</g>`;
    }
    const outline = highlighted && (localStone || trial) ? edgeHighlight : '';
    return `<g transform="translate(${x} ${y})" data-room-cell="${index}" data-piece="${value}">${outline}${mark}${label}</g>`;
  }).join('');
}
