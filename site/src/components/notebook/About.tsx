import { EXAMPLES } from "../../lib/examples";

/* What RegexSolver Notebook is, in a few sentences: the text of the page
   itself, server-rendered, for screen readers, search engines and AI
   assistants (the workspace only fills in in the browser). Visually hidden,
   so the workspace stays the whole page, with nothing to scroll to under
   it; plain text, nothing focusable, so the keyboard never lands on it. */
export const About = () => (
  <section aria-labelledby="about-notebook" className="sr-only">
    <h2 id="about-notebook">RegexSolver Notebook</h2>
    <p>
      A notebook for regular expressions, in your browser. Write one pattern per line, combine lines with
      set operations (union, intersection, difference, complement), and see what each line matches: how
      many strings, which ones, and how it compares with another line.
    </p>
    <p>
      An <code>assert</code> line checks what must hold, such as two patterns matching the same strings,
      and shows the string that proves it wrong. Any line converts back to a regex, and the notebook exports
      as a Rust program on the regexsolver crate, the engine behind every answer here. What you type stays
      in your browser.
    </p>
    <h3>Questions it answers</h3>
    <ul>
      {EXAMPLES.map((e) => (
        <li key={e.id}>
          {e.title} {e.blurb}
        </li>
      ))}
    </ul>
  </section>
);
