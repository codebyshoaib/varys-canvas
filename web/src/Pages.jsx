// The pages that aren't a note or a board: the first page, and what is in a folder.
import React from 'react'
import { Icon } from './icons.jsx'
import { ago } from './tree.js'

const Item = ({ icon, name, meta, onClick }) => (
  <button className="item" onClick={onClick}><Icon name={icon} /><span className="label">{name}</span>{meta && <span className="meta">{meta}</span>}</button>
)

const Makers = ({ actions, folder }) => (
  <div className="makers">
    <button className="btn" onClick={() => actions.newNote(folder)}><Icon name="note" />New note</button>
    <button className="btn" onClick={() => actions.newBoard(folder)}><Icon name="board" />New board</button>
    <button className="btn" onClick={() => actions.newFolder(folder)}><Icon name="folder-new" />New folder</button>
  </div>
)

export function Home({ data, open, actions }) {
  const recent = data?.recent || []
  return (
    <div className="list-page"><div>
      <h1>{data && !data.tree.length ? 'Nothing here yet' : 'Open or start something'}</h1>
      <Makers actions={actions} />
      {recent.length > 0 && <><h2>Recent</h2>
        {recent.map((r) => <Item key={r.note || r.canvas + '/' + r.page} icon={r.note ? 'note' : 'board'} name={r.title} meta={ago(r.at)}
          onClick={() => (r.note ? open(r.note) : open(r.canvas, r.page))} />)}
      </>}
    </div></div>
  )
}

export function Folder({ node, go, open, actions }) {
  return (
    <div className="list-page"><div>
      <h1>{node.name}</h1>
      <Makers actions={actions} folder={node.path} />
      {node.children.map((n) => n.type === 'folder' ? <Item key={n.path} icon="folder" name={n.name} onClick={() => go(n.path)} />
        : n.type === 'note' ? <Item key={n.path} icon="note" name={n.title} onClick={() => open(n.path)} />
        : <Item key={n.path} icon={n.pages.length > 1 ? 'boards' : 'board'} name={n.title} meta={n.pages.length > 1 ? `${n.pages.length} pages` : ''} onClick={() => open(n.path, n.pages[0]?.id)} />)}
      {!node.children.length && <p className="hint">This folder is empty.</p>}
    </div></div>
  )
}
