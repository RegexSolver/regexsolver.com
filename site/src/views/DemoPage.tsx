"use client";

import { Page } from "../components/Page";
import { Notebook } from "../components/notebook/Notebook";

export const DemoPage = () => (
  <Page>
    <h1 className="display text-(length:--t-h2)">Demo</h1>
    <p className="mt-4 mb-10 leading-relaxed text-muted-foreground">
      Runs in your browser, on regexsolver compiled to WebAssembly: nothing is
      sent anywhere. Each line of the notebook names a term, made from a
      pattern or from the lines above it. Select a line to count its strings,
      list them, test them, compare it with another line or convert it back
      to a pattern. The address bar keeps the notebook, so it can be shared by
      its link.
    </p>
    <Notebook />
  </Page>
);
