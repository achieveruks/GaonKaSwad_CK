import React from 'react';
import { MapPin, X } from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';

interface PinOnboardingBubbleProps {
  isVisible: boolean;
  onOpenLocationModal: () => void;
  onDismiss: () => void;
}

export const PinOnboardingBubble: React.FC<PinOnboardingBubbleProps> = ({
  isVisible,
  onOpenLocationModal,
  onDismiss,
}) => {
  const prefersReducedMotion = useReducedMotion();

  return (
    <AnimatePresence>
      {isVisible && (
        <motion.aside
          role="region"
          aria-label="Delivery PIN setup prompt"
          initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.96 }}
          animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.97 }}
          transition={
            prefersReducedMotion
              ? { duration: 0.12 }
              : { type: 'spring', stiffness: 380, damping: 26, mass: 0.8 }
          }
          className="absolute top-full -left-14 sm:-left-12 md:left-0 mt-2.5 z-50 w-[min(20.5rem,calc(100vw-1rem))] sm:w-[21rem]"
        >
          <div className="relative bg-white border border-amber-200 rounded-2xl shadow-lg p-4 text-left animate-pin-bubble-float">
            {/* Upward Pointer Caret aligned with top-left Enter PIN button */}
            <div
              aria-hidden="true"
              className="absolute -top-[7px] left-[4.75rem] sm:left-[4.25rem] md:left-5 w-3.5 h-3.5 rotate-45 bg-white border-l border-t border-amber-200"
            />

            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-amber-50 border border-amber-200/80 flex items-center justify-center shrink-0 mt-0.5">
                  <MapPin className="w-4 h-4 text-amber-800" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-heading text-sm font-bold text-stone-900 leading-snug">
                    Find your nearby SwadClick Kitchen
                  </h3>
                  <p className="text-xs text-stone-600 leading-relaxed mt-1">
                    Enter your 6-digit PIN code to unlock your nearest kitchen’s live menu, fresh stock, and 30–40 min doorstep delivery.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={onDismiss}
                aria-label="Dismiss PIN prompt"
                className="p-2 -mr-1.5 -mt-1.5 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-100 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-3 pl-[2.625rem]">
              <button
                type="button"
                onClick={onOpenLocationModal}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[40px] rounded-xl bg-amber-800 hover:bg-amber-900 text-white text-xs font-bold shadow-xs transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700 cursor-pointer whitespace-nowrap shrink-0"
              >
                <span>Enter PIN Code</span>
              </button>
            </div>
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
};
