import { Header } from "./Header";
import { Footer } from "./Footer";

/* Every page's frame: the bar, one centred column, the footer. A `wide`
   page (the demo's workspace) spans the window instead, the bar with it, lays
   out its own content and has no footer. */
export const Page = ({
  children,
  wide = false,
}: {
  children: React.ReactNode;
  wide?: boolean;
}) => (
  <div className="w-full min-h-screen flex flex-col bg-background text-foreground selection:bg-set-a/20 font-sans antialiased">
    <Header wide={wide} />
    <main className="w-full flex-1">
      {wide ? (
        children
      ) : (
        <div className="max-w-3xl mx-auto px-5 pt-10 md:pt-16 pb-20">
          {children}
        </div>
      )}
    </main>
    {!wide && <Footer />}
  </div>
);
