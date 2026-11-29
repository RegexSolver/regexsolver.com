import type { Metadata } from "next";
import { JsonLd } from "@/components/JsonLd";
import { breadcrumb, OG_NOTEBOOK_IMAGE, og, SITE_URL } from "@/lib/seo";
import { DemoPage } from "@/views/DemoPage";

// The product is RegexSolver Notebook. Breadcrumb / sitelink name. The tab
// + SERP title is metaTitle, "Notebook - …": with the " | RegexSolver"
// template it should land at 50-60 chars. Once open, the browser tab names
// the notebook on screen instead (`Notebook.tsx`). A shared link previews
// with shareTitle: the fragment that carries the notebook reaches no
// server, so every notebook's link previews the same, and the title has to
// make the click.
const title = "Notebook";
const metaTitle = "Notebook - Combine, compare and test regexes";
const shareTitle = "RegexSolver Notebook: find the string that breaks your regex";
const description =
  "Check if two regexes match the same strings, find the string that breaks one, count and list their matches. A free regex notebook in your browser.";

export const metadata: Metadata = {
  title: metaTitle,
  description,
  alternates: { canonical: "/demo/" },
  openGraph: { ...og({ title: shareTitle, description, url: "/demo/" }), images: [OG_NOTEBOOK_IMAGE] },
  twitter: { title: shareTitle, description, images: [OG_NOTEBOOK_IMAGE] },
};

/* The notebook as an application, for search engines and AI assistants. */
const application = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  "@id": `${SITE_URL}/demo/#app`,
  name: "RegexSolver Notebook",
  url: `${SITE_URL}/demo/`,
  description,
  applicationCategory: "DeveloperApplication",
  operatingSystem: "Any",
  browserRequirements: "Requires JavaScript and WebAssembly",
  isAccessibleForFree: true,
  offers: { "@type": "Offer", price: "0", priceCurrency: "EUR" },
  publisher: { "@id": `${SITE_URL}/#organization` },
  featureList: [
    "Combine regexes with union, intersection, difference and complement",
    "Check whether two regexes match the same strings, with a counterexample",
    "Count the strings a regex matches and list examples",
    "Assert properties of regexes, such as subset or emptiness",
    "Convert a combination back to a single regex",
    "Export the notebook as a Rust program using the regexsolver crate",
  ],
};

export default function Page() {
  return (
    <>
      <JsonLd
        data={breadcrumb([
          { name: "Home", path: "/" },
          { name: title, path: "/demo/" },
        ])}
      />
      <JsonLd data={application} />
      <DemoPage />
    </>
  );
}
