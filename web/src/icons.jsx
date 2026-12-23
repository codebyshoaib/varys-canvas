// The app's own icons: thin outlines on a 20-pixel grid, in the colour of the text around them.
import React from 'react'

const PATHS = {
  sidebar: 'M3.5 4.5h13v11h-13zM8 4.5v11',
  folder: 'M3 6.2c0-.7.5-1.2 1.2-1.2h3.4l1.7 1.8h6.5c.7 0 1.2.5 1.2 1.2v6.3c0 .7-.5 1.2-1.2 1.2H4.2c-.7 0-1.2-.5-1.2-1.2z',
  'folder-open': 'M3 14.3V6.2C3 5.5 3.5 5 4.2 5h3.4l1.7 1.8h5.5c.7 0 1.2.5 1.2 1.2v1.3M3 14.6l1.9-4.6c.2-.4.6-.7 1.1-.7h10.6c.6 0 1 .6.8 1.2l-1.5 4c-.2.6-.7 1-1.3 1H4.2A1.2 1.2 0 0 1 3 14.3z',
  'folder-new': 'M17 9V8c0-.7-.5-1.2-1.2-1.2H9.3L7.6 5H4.2C3.5 5 3 5.5 3 6.2v8.1c0 .7.5 1.2 1.2 1.2h6M14.8 11.5v5M12.3 14h5',
  note: 'M5.5 3.5h6l3.5 3.5v9.5h-9.5zM11.3 3.7v3.5h3.5M7.8 10h4.7M7.8 13h4.7',
  board: 'M4 4h12v12H4zM6.5 12.8l2.3-2.9 1.9 2 1.2-1.3 1.7 2.2M12.6 7.3h.01',
  boards: 'M6.5 3.5h10v10h-10zM13.5 13.5v3h-10v-10h3',
  page: 'M4 5.5h12v9H4z',
  plus: 'M10 4.5v11M4.5 10h11',
  close: 'M5.5 5.5l9 9M14.5 5.5l-9 9',
  search: 'M9 4a5 5 0 1 0 0 10A5 5 0 0 0 9 4zM12.7 12.7l3.6 3.6',
  dots: 'M5 10h.01M10 10h.01M15 10h.01',
  back: 'M12 5l-5 5 5 5',
  forward: 'M8 5l5 5-5 5',
  expand: 'M11.5 4H16v4.5M16 4l-5 5M8.5 16H4v-4.5M4 16l5-5',
  outline: 'M4 5.5h12M4 10h8M4 14.5h10',
  smile: 'M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM7.3 11.5c1.3 2 4.1 2 5.4 0M7.8 8.3h.01M12.2 8.3h.01',
  picture: 'M4 4.5h12v11H4zM4.2 13.5l3.6-3.7 2.4 2.3 2-2 3.6 3.6M12.7 7.5h.01',
  lock: 'M5.5 9.2h9v6.8h-9zM7.3 9V6.8a2.7 2.7 0 0 1 5.4 0V9',
  sticky: 'M4 4h12v7.5L11.5 16H4zM16 11.5h-4.5V16',
}

export function Icon({ name, size = 18 }) {
  return (
    <svg className={'icon icon-' + name} width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <path d={PATHS[name]} strokeWidth={name === 'dots' ? 2.2 : 1.4} />
    </svg>
  )
}

/** The same, as text: for the parts of a note that aren't drawn by React. */
export const iconHtml = (name, size = 18) =>
  `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 20 20" aria-hidden="true"><path d="${PATHS[name]}" stroke-width="${name === 'dots' ? 2.2 : 1.4}"/></svg>`
