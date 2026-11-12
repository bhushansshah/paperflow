// One-screen guide (heuristic H10): how to grow a graph, what each icon and colour means.
import { Icon } from './icons'

export function HelpDialog({ onClose }: { onClose: () => void }) {
  return (
    <div className="dialog-backdrop" onMouseDown={onClose}>
      <div className="dialog help-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal aria-labelledby="help-title">
        <h2 id="help-title">How PaperFlow works</h2>
        <ol className="help-steps">
          <li><b>New graph from PDF</b>: PaperFlow answers “What is this paper doing?” and a few starting questions.</li>
          <li>On a card, <Icon name="followups" size={13} /> suggests 2–3 next questions. They appear as numbered dots; click a dot to see its question.</li>
          <li>Pick a dot, then <b>Answer</b>: the answer becomes a new card next to this one.</li>
          <li>Or ask your own question with <Icon name="ask" size={13} />.</li>
        </ol>

        <h3>Buttons on a card</h3>
        <ul className="help-legend">
          <li><Icon name="followups" size={14} /> Suggest follow-up questions</li>
          <li><Icon name="ask" size={14} /> Ask your own question</li>
          <li><Icon name="regenerate" size={14} /> Regenerate the answer</li>
          <li><Icon name="edit" size={14} /> Edit the question (answer it again afterwards)</li>
          <li><Icon name="delete" size={14} /> Delete the card and its branch (you can undo)</li>
          <li><span className="quote-chip">❝ p.5</span> Show the supporting passage, highlighted in the paper</li>
          <li><span className="collapse-btn">▾ 4</span> Hide or show the cards below</li>
        </ul>

        <h3>Follow-up dots</h3>
        <p className="help-key">
          <span className="followup-dot followup-dot-mini dot-suggested" /> open
          <span className="followup-dot followup-dot-mini dot-answered" /> answered: it has a card
          <span className="followup-dot followup-dot-mini dot-not_in_paper" /> the paper does not say
          <span className="followup-dot followup-dot-mini dot-error" /> failed: answer again
        </p>

        <h3>Layouts</h3>
        <p><b>Compact layout</b> grows branches outward from the main card. <b>Lanes</b> gives each starting question a column.
          <b> Tree</b> re-arranges everything after each change. <b>Manual</b> lets you place cards yourself.
          Changing the layout can be undone.</p>

        <h3>Shortcuts</h3>
        <p><kbd>/</kbd> find a question · <kbd>Enter</kbd> send · <kbd>Esc</kbd> cancel · scroll or pinch to zoom. Zoomed out, cards show just
          their question, state colour and follow-up dots; further out, the graph becomes a map of its shapes.</p>

        <div className="dialog-buttons">
          <button className="btn btn-primary" onClick={onClose} autoFocus>Got it</button>
        </div>
      </div>
    </div>
  )
}
