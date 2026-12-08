import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';

export type ScrollTargetPosition = 'top' | 'middle' | 'bottom';

function findActiveScrollableElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>('[data-scroll-container="main"]')
  );
  for (const el of candidates) {
    if (el.scrollHeight > el.clientHeight + 40) {
      return el;
    }
  }
  return null;
}

export function scrollPageToPosition(
  target: ScrollTargetPosition,
  behavior: ScrollBehavior = 'smooth'
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const docEl = document.scrollingElement || document.documentElement;
  const innerScroller = findActiveScrollableElement();

  if (target === 'top') {
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && activeEl.tagName === 'BUTTON') {
      activeEl.blur();
    }
    if (innerScroller) {
      if (behavior === 'smooth' && typeof innerScroller.scrollTo === 'function') {
        innerScroller.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
      } else {
        innerScroller.scrollTop = 0;
        innerScroller.scrollLeft = 0;
      }
    }
    if (behavior === 'smooth' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
    } else {
      if (docEl) {
        docEl.scrollTop = 0;
        docEl.scrollLeft = 0;
      }
      document.documentElement.scrollTop = 0;
      if (document.body) document.body.scrollTop = 0;
      window.scrollTo?.({ top: 0, left: 0, behavior: 'auto' });
    }
    return;
  }

  const ratio = target === 'middle' ? 0.5 : 1;

  if (innerScroller) {
    const maxInner = Math.max(0, innerScroller.scrollHeight - innerScroller.clientHeight);
    const nextInnerTop = Math.round(maxInner * ratio);
    if (typeof innerScroller.scrollTo === 'function') {
      innerScroller.scrollTo({ top: nextInnerTop, behavior });
    } else {
      innerScroller.scrollTop = nextInnerTop;
    }
  }

  const maxDoc = Math.max(0, (docEl?.scrollHeight || 0) - window.innerHeight);
  if (maxDoc > 0) {
    const nextDocTop = Math.round(maxDoc * ratio);
    if (typeof window.scrollTo === 'function') {
      window.scrollTo({ top: nextDocTop, behavior });
    } else if (docEl) {
      docEl.scrollTop = nextDocTop;
    }
  }
}

export const PageScrollRail: React.FC = () => {
  const [canScroll, setCanScroll] = useState(false);
  const [scrollFraction, setScrollFraction] = useState(0);

  const measure = useCallback(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const inner = findActiveScrollableElement();
    const docEl = document.scrollingElement || document.documentElement;
    const docMax = Math.max(0, (docEl?.scrollHeight || 0) - window.innerHeight);
    const innerMax = inner ? Math.max(0, inner.scrollHeight - inner.clientHeight) : 0;

    const useInner = innerMax > docMax && innerMax > 80;
    const maxScroll = useInner ? innerMax : docMax;
    const currentTop = useInner
      ? inner?.scrollTop || 0
      : window.scrollY || docEl?.scrollTop || 0;

    setCanScroll(maxScroll > 120);
    setScrollFraction(maxScroll > 0 ? Math.min(1, Math.max(0, currentTop / maxScroll)) : 0);
  }, []);

  useEffect(() => {
    measure();
    const handleScroll = () => measure();
    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleScroll, { passive: true });
    document.addEventListener('scroll', handleScroll, { passive: true, capture: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      ro = new ResizeObserver(() => measure());
      ro.observe(document.body);
    }

    const interval = window.setInterval(measure, 800);
    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleScroll);
      document.removeEventListener('scroll', handleScroll, true);
      ro?.disconnect();
      window.clearInterval(interval);
    };
  }, [measure]);

  if (!canScroll) return null;

  const atTop = scrollFraction <= 0.03;
  const nearMiddle = scrollFraction >= 0.35 && scrollFraction <= 0.65;
  const atBottom = scrollFraction >= 0.97;

  return (
    <div
      role="navigation"
      aria-label="Quick page scroll controls"
      className="fixed right-2.5 sm:right-3 top-1/2 -translate-y-1/2 z-30 print:hidden flex flex-col items-center gap-1 rounded-full bg-white/90 backdrop-blur-md border border-slate-200/90 shadow-lg p-1"
    >
      <button
        type="button"
        onClick={() => scrollPageToPosition('top', 'smooth')}
        aria-label="Scroll to top"
        title="Jump to top"
        className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
          atTop
            ? 'text-slate-300 hover:text-primary hover:bg-slate-100'
            : 'text-primary hover:bg-accent-tint hover:text-primary-dark'
        }`}
      >
        <ChevronUp className="w-4 h-4" />
      </button>

      <button
        type="button"
        onClick={() => scrollPageToPosition('middle', 'smooth')}
        aria-label="Scroll to middle of page"
        title="Jump to middle"
        className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-accent-tint transition-colors cursor-pointer group"
      >
        <span
          className={`rounded-full transition-all ${
            nearMiddle
              ? 'w-2.5 h-2.5 bg-accent ring-2 ring-accent/35'
              : 'w-2 h-2 bg-slate-400 group-hover:bg-primary group-hover:scale-110'
          }`}
        />
      </button>

      <button
        type="button"
        onClick={() => scrollPageToPosition('bottom', 'smooth')}
        aria-label="Scroll to bottom"
        title="Jump to bottom"
        className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
          atBottom
            ? 'text-slate-300 hover:text-primary hover:bg-slate-100'
            : 'text-primary hover:bg-accent-tint hover:text-primary-dark'
        }`}
      >
        <ChevronDown className="w-4 h-4" />
      </button>
    </div>
  );
};
