export type SkeletonShape = "text" | "title" | "badge" | "button" | "block" | "circle";

/**
 * The place of something still loading, at its final size, so nothing moves when it arrives.
 * Decoration only: the region that loads says so itself (aria-busy and a status line).
 */
export function Skeleton({
  shape = "text",
  width = "full",
}: {
  shape?: SkeletonShape;
  width?: "full" | "3/4" | "1/2" | "1/4";
}) {
  return (
    <span className={`lr-skeleton lr-skeleton--${shape}`} data-width={width} aria-hidden="true" />
  );
}
