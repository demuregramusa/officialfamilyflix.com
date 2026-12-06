import { useId, type SVGProps } from "react";
import { Link } from "wouter";
import { cn } from "@/lib/utils";

export interface BrandLogoProps extends SVGProps<SVGSVGElement> {
  className?: string;
}

export function BrandLogo({ className, ...props }: BrandLogoProps) {
  const uid = useId().replace(/:/g, "");
  const gradId = `ff-lime-3d-${uid}`;
  const shadowId = `ff-drop-3d-${uid}`;

  return (
    <svg
      className={cn("brand-logo", className)}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <defs>
        <linearGradient id={gradId} x1="15%" y1="10%" x2="85%" y2="90%">
          <stop offset="0%" stopColor="#B8FF33" />
          <stop offset="50%" stopColor="#8EE000" />
          <stop offset="100%" stopColor="#589C00" />
        </linearGradient>
        <filter id={shadowId} x="-15%" y="-15%" width="135%" height="140%">
          <feDropShadow dx="0" dy="2.5" stdDeviation="2" floodColor="#000000" floodOpacity="0.65" />
        </filter>
      </defs>
      {/* Lime-green 3D pitched roof & chimney */}
      <path
        d="M32 6L6 26.5c-1.8 1.4-2.1 4-.6 5.6 1.4 1.5 3.7 1.6 5.3.4L32 15.8l21.3 16.7c1.6 1.2 3.9 1.1 5.3-.4 1.5-1.6 1.2-4.2-.6-5.6L50 20.2V13.5c0-1.4-1.1-2.5-2.5-2.5h-4c-1.4 0-2.5 1.1-2.5 2.5v2.2L32 6Z"
        fill={`url(#${gradId})`}
        filter={`url(#${shadowId})`}
      />
      {/* House perimeter walls */}
      <path
        d="M13.5 31.5V51c0 2.8 2.2 5 5 5H24M50.5 31.5V51c0 2.8-2.2 5-5 5H45M13.5 31.5L32 17.5l18.5 14"
        stroke="currentColor"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        filter={`url(#${shadowId})`}
      />
      {/* Central 3D green play button */}
      <path
        d="M25.5 26.5c0-1.9 2.1-3.1 3.7-2l12.2 7.8c1.5 1 1.5 3.1 0 4.1l-12.2 7.8c-1.6 1-3.7-.1-3.7-2V26.5Z"
        fill={`url(#${gradId})`}
        filter={`url(#${shadowId})`}
      />
      {/* Family silhouettes */}
      <g filter={`url(#${shadowId})`}>
        <circle cx="31.5" cy="43.5" r="3" fill="currentColor" />
        <circle cx="40.5" cy="41.5" r="2.6" stroke="currentColor" strokeWidth="2.2" />
        <circle cx="46.5" cy="36.5" r="2.4" stroke="currentColor" strokeWidth="2.2" />
        <path
          d="M27.2 56v-4.2c0-2.4 1.9-4.3 4.3-4.3h6c2.4 0 4.3 1.9 4.3 4.3V56"
          fill="currentColor"
        />
        <path
          d="M44 43.2c2.2 0 4 1.8 4 4V56"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}

export function FamilyFlixLogo({ className }: { className?: string }) {
  return (
    <Link
      href="/"
      aria-label="FamilyFlix home"
      className={cn(
        "brand-lockup group inline-flex shrink-0 items-center gap-2.5 rounded-sm leading-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background",
        className,
      )}
    >
      <span
        aria-hidden
        className="brand-badge-3d inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-[10px]"
      >
        <img src="/icon-192.png?v=20261205-3d" alt="" draggable={false} className="size-full object-cover" />
      </span>
      <span className="brand-word text-[22px] font-extrabold leading-none tracking-[-0.03em] text-[#f5f5f5]">
        family<b>flix</b>
      </span>
    </Link>
  );
}
