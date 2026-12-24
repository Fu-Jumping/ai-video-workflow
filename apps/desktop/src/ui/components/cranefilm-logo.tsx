import { useId } from "react";

export function CraneFilmLogo({ size = 24, className }: { size?: number; className?: string }) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/gu, "");
  const pageTopId = `cf-page-top-${uid}`;
  const shadowId = `cf-shadow-${uid}`;
  const flapId = `cf-flap-${uid}`;
  const wingCyanId = `cf-wing-cyan-${uid}`;
  const wingMintId = `cf-wing-mint-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={pageTopId} x1="42" y1="90" x2="161" y2="351" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2252e0" />
          <stop offset="100%" stopColor="#1d48cf" />
        </linearGradient>
        <linearGradient id={shadowId} x1="161" y1="161" x2="42" y2="351" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#183db8" />
          <stop offset="100%" stopColor="#1d46cc" />
        </linearGradient>
        <linearGradient id={flapId} x1="42" y1="351" x2="185" y2="421" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2964ee" />
          <stop offset="100%" stopColor="#255ee8" />
        </linearGradient>
        <linearGradient id={wingCyanId} x1="185" y1="90" x2="328" y2="380" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0cc0e0" />
          <stop offset="100%" stopColor="#08accb" />
        </linearGradient>
        <linearGradient id={wingMintId} x1="328" y1="173" x2="470" y2="310" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#19bfa9" />
          <stop offset="100%" stopColor="#13ad9a" />
        </linearGradient>
      </defs>
      <polygon points="42,90 161,161 161,233 185,233 185,421 161,421 42,351" fill="#1e4cd6" />
      <polygon points="42,90 161,161 42,351" fill={`url(#${pageTopId})`} />
      <polygon points="161,161 161,233 42,351" fill={`url(#${shadowId})`} />
      <polygon points="42,351 161,233 185,421 161,421" fill={`url(#${flapId})`} />
      <polygon points="185,90 470,255.5 185,421" fill={`url(#${wingCyanId})`} />
      <polygon points="327.5,172.75 470,255.5 185,421" fill={`url(#${wingMintId})`} />
    </svg>
  );
}
