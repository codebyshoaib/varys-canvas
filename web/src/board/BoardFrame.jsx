// The place of the editor for a board in a note: exactly over the board's block in the text, which it
// follows, or over the whole page at full size. It is never moved in the document, so going to full
// size and back keeps the editor as it is.
import React, { useLayoutEffect, useState } from 'react'
import { Icon } from '../icons.jsx'
import BoardPane from './BoardPane.jsx'

export function BoardFrame({ view, layer, full, closing, onFull, onDone, ...pane }) {
  const [box, setBox] = useState(null)
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    const place = () => {
      const [a, b] = [view.dom.getBoundingClientRect(), layer.getBoundingClientRect()]
      if (a.width) setBox({ left: a.left - b.left, top: a.top - b.top, width: a.width, height: a.height })
    }
    place()
    const seen = new ResizeObserver(place)
    seen.observe(view.dom)
    seen.observe(layer.parentElement)
    return () => seen.disconnect()
  }, [view, layer])
  return (
    <div className={'board-frame' + (full ? ' full' : '') + (ready ? ' ready' : '') + (closing ? ' closing' : '')} style={full ? undefined : box}>
      {!full && <div className="frame-bar">
        <span className="label">{pane.title}</span>
        <button className="tool" aria-label="Sticky note" title="Sticky note" onClick={() => pane.paneRef.current?.sticky()}><Icon name="sticky" /></button>
        <button className="tool" aria-label="Full size" title="Full size" onClick={onFull}><Icon name="expand" /></button>
        <button className="btn small" onClick={onDone}>Done</button>
      </div>}
      {box && <BoardPane {...pane} full={full} onReady={() => setReady(true)} />}
    </div>
  )
}
