/* Calendar export (task 14): builds a real .ics file from the personal
   agenda (Plan A and Plan B items) and triggers the download. Same wire
   format as the original prototype export, extracted for reuse. */

export function buildICS(cfg, sessions, ids) {
  const d = String(cfg?.event?.date ?? '').replace(/-/g, '');
  const events = (sessions ?? [])
    .filter((s) => ids.includes(s.id))
    .map((s) =>
      [
        'BEGIN:VEVENT',
        'UID:' + s.id + '@' + d + '.evvy',
        'DTSTART:' + d + 'T' + s.start.replace(':', '').padStart(4, '0') + '00',
        'DTEND:' + d + 'T' + s.end.replace(':', '').padStart(4, '0') + '00',
        'SUMMARY:' + (cfg?.event?.name ?? 'Evvy') + ' — ' + s.title,
        'LOCATION:' + ((cfg?.rooms ?? []).find((r) => r.id === s.room)?.name ?? s.room ?? ''),
        'END:VEVENT',
      ].join('\r\n')
    );
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Evvy//EN'].concat(events, ['END:VCALENDAR']).join('\r\n');
}

export function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function downloadICS(cfg, sessions, ids) {
  downloadBlob(
    new Blob([buildICS(cfg, sessions, ids)], { type: 'text/calendar' }),
    String(cfg?.event?.name ?? 'agenda').replace(/\W+/g, '-') + '.ics'
  );
}
