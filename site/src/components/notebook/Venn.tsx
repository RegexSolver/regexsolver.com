import type { Comparison } from "../../lib/notebook";

/* Two lines as two circles in the site's two inks, placed as their languages
   relate: the same, one inside the other, apart, or overlapping (the overlap
   in the computed colour). */
export const Venn = ({
  comparison,
  label,
  className = "w-[200px] h-auto",
}: {
  comparison: Comparison;
  label: string;
  className?: string;
}) => {
  const { equivalent, subset, superset, disjoint } = comparison;
  const a = "fill-(--set-a-12) stroke-set-a";
  const b = "fill-(--set-b-12) stroke-set-b";
  return (
    <svg
      viewBox="0 0 220 120"
      role="img"
      aria-label={label}
      className={`shrink-0 [&_circle]:stroke-[6] ${className}`}
    >
      {equivalent ? (
        <>
          <circle cx="110" cy="60" r="48" className="fill-overlap/85 stroke-set-a" />
          <circle cx="110" cy="60" r="53" className="fill-none stroke-set-b [stroke-dasharray:4_3]" />
        </>
      ) : subset ? (
        <>
          <circle cx="110" cy="60" r="56" className={b} />
          <circle cx="96" cy="66" r="28" className="fill-overlap/85 stroke-set-a" />
        </>
      ) : superset ? (
        <>
          <circle cx="110" cy="60" r="56" className={a} />
          <circle cx="124" cy="66" r="28" className="fill-overlap/85 stroke-set-b" />
        </>
      ) : disjoint ? (
        <>
          <circle cx="58" cy="60" r="40" className={a} />
          <circle cx="162" cy="60" r="40" className={b} />
        </>
      ) : (
        <>
          <defs>
            <clipPath id="venn-a">
              <circle cx="88" cy="60" r="46" />
            </clipPath>
          </defs>
          <circle cx="88" cy="60" r="46" className={a} />
          <circle cx="132" cy="60" r="46" className={b} />
          <circle cx="132" cy="60" r="46" clipPath="url(#venn-a)" className="fill-overlap/85 stroke-none" />
        </>
      )}
    </svg>
  );
};
