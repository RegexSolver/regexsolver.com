"use client";

import { Page } from "../components/Page";
import { Notebook } from "../components/notebook/Notebook";

/* The demo is a workspace: the page frame spans the window and the notebook
   lays out the rest, its title and intro included. */
export const DemoPage = () => (
  <Page wide>
    <Notebook />
  </Page>
);
