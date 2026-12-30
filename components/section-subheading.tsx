import type { ReactNode } from "react";

export function SectionSubheading({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h3 id={id} className="scroll-mt-28 text-[0.9375rem] font-semibold leading-6 tracking-[-0.01em] text-foreground">
      {children}
    </h3>
  );
}
