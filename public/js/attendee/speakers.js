/* Speaker profiles (task 14): lookup + profile sheet markup. photo_url is an
   optional event-config field; the sheet renders a photo when the event
   carries one, initials otherwise. Returns plain HTML strings — main.js
   mounts them in the overlay layer and owns the click wiring. */

import { esc, initials, roomName } from './util.js';

export function speakerById(cfg, id) {
  return (cfg?.speakers ?? []).find((p) => p.id === id) ?? null;
}

export function speakerSessions(cfg, speakerId) {
  return (cfg?.sessions ?? []).filter((s) => (s.speakers ?? []).includes(speakerId));
}

export function speakerSheetHTML(cfg, speaker, labels) {
  if (!speaker) return '';
  const sessions = speakerSessions(cfg, speaker.id)
    .map(
      (s) => `<button class="item" data-act="open" data-id="${esc(s.id)}">
        <span class="row between small muted"><span>${esc(s.start)}–${esc(s.end)}</span><span>${esc(roomName(cfg, s.room))}</span></span>
        <strong>${esc(s.title)}</strong>
      </button>`
    )
    .join('');
  const photo = speaker.photo_url
    ? `<img class="profile-photo" src="${esc(speaker.photo_url)}" alt="${esc(speaker.name)}">`
    : `<span class="avatar" aria-hidden="true">${esc(initials(speaker.name))}</span>`;
  return `<div class="overlay" data-act="close"><div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(speaker.name)}" data-stop>
    <div class="row between"><span class="muted">${esc(labels.speakersTitle)}</span><button class="btn icon ghost" data-act="close" aria-label="Close">✕</button></div>
    <div class="row">${photo}<span class="stack" style="min-width:0">
      <strong class="big">${esc(speaker.name)}</strong>
      <span class="muted">${esc(speaker.role ?? '')}</span>
    </span></div>
    ${speaker.bio ? `<p class="small">${esc(speaker.bio)}</p>` : ''}
    <h3>${esc(labels.theirSessions)}</h3>
    <div class="stack">${sessions || '<p class="muted">—</p>'}</div>
  </div></div>`;
}
