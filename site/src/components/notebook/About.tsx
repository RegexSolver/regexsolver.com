import { type Example, EXAMPLES } from "../../lib/examples";

/* What RegexSolver Notebook is, in a few sentences, under the workspace: the
   text of the page itself, server-rendered, for visitors who scroll, search
   engines and AI assistants (the workspace only fills in in the browser).
   The examples' questions open them. */
export const About = ({ onExample }: { onExample: (example: Example) => void }) => (
  <section aria-labelledby="about-notebook" className="ph-no-capture max-w-3xl mx-auto px-5 py-14 flex flex-col gap-4 text-[0.9375rem] text-muted-foreground">
    <h2 id="about-notebook" className="font-mono text-base font-bold text-foreground">
      RegexSolver Notebook
    </h2>
    <p>
      A notebook for regular expressions, in your browser. Write one pattern per line, combine lines with
      set operations (union, intersection, difference, complement), and see what each line matches: how
      many strings, which ones, and how it compares with another line.
    </p>
    <p>
      An <code className="font-mono text-foreground">assert</code> line checks what must hold, such as two
      patterns matching the same strings, and shows the string that proves it wrong. Any line converts back
      to a regex, and the notebook exports as a Rust program on the regexsolver crate, the engine behind
      every answer here. What you type stays in your browser.
    </p>
    <h3 className="mt-2 font-mono text-[0.8125rem] font-bold text-foreground">Questions it answers</h3>
    <ul className="flex flex-col gap-1.5">
      {EXAMPLES.map((e) => (
        <li key={e.id}>
          <button
            type="button"
            onClick={() => {
              onExample(e);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            className="text-left text-foreground underline decoration-dotted underline-offset-4 hover:text-set-a cursor-pointer transition-colors"
          >
            {e.title}
          </button>{" "}
          <span>{e.blurb}</span>
        </li>
      ))}
    </ul>
  </section>
);
