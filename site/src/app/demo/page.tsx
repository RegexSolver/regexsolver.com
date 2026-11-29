import type { Metadata } from "next";
import { JsonLd } from "@/components/JsonLd";
import { breadcrumb, OG_IMAGE, og } from "@/lib/seo";
import { DemoPage } from "@/views/DemoPage";

// The product is RegexSolver Notebook. Breadcrumb / sitelink name. The tab
// + SERP title is metaTitle, "Notebook - …": with the " | RegexSolver"
// template it should land at 50-60 chars. Once open, the browser tab names
// the notebook on screen instead (`Notebook.tsx`).
const title = "Notebook";
const metaTitle = "Notebook - Combine, compare and test regexes";
const description =
  "RegexSolver Notebook, in your browser: combine regexes line by line, count and compare what they match, assert what must hold, and get the same program in Rust.";

export const metadata: Metadata = {
  title: metaTitle,
  description,
  alternates: { canonical: "/demo/" },
  openGraph: og({ title: metaTitle, description, url: "/demo/" }),
  twitter: { title: metaTitle, description, images: [OG_IMAGE] },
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
      <DemoPage />
    </>
  );
}
