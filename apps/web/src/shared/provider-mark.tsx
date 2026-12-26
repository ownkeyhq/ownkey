import { Store01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { clsx } from "cn/lite";

interface Mark {
  name: string;
  shortName?: string;
  viewBox: string;
  paths: string[];
  round?: true;
}

// Lemon Squeezy, Paddle and Stripe are Simple Icons paths, CC0, https://simpleicons.org. Polar is
// its logomark from https://polar.sh/brand, drawn inside a circle. EDD is the Downloads cart icon of the plugin's admin menu
// ($icon-edd-cart in assets/src/scss/variables/_icons.scss), GPL-2.0.
const paddleMark = {
  viewBox: "0 0 24 24",
  paths: [
    "M2.363 7.904v.849a3.95 3.95 0 0 1 3.65 2.425c.198.476.3.987.299 1.502h.791c0-1.04.416-2.037 1.157-2.772a3.962 3.962 0 0 1 2.792-1.149V7.91a3.959 3.959 0 0 1-3.65-2.425 3.893 3.893 0 0 1-.299-1.502h-.791c0 1.04-.416 2.037-1.157 2.772a3.96 3.96 0 0 1-2.792 1.149M13.105 2.51H6.312V0h6.793c4.772 0 8.532 3.735 8.532 8.314 0 4.58-3.76 8.314-8.532 8.314H9.156V24H6.312v-9.882h6.793c3.319 0 5.688-2.352 5.688-5.804 0-3.451-2.37-5.804-5.688-5.804",
  ],
};

const marks = {
  lemonsqueezy: {
    name: "Lemon Squeezy",
    viewBox: "0 0 24 24",
    paths: [
      "m7.4916 10.835 2.3748-6.5114a3.1497 3.1497 0 0 0-.065-2.3418C9.0315.183 6.9427-.398 5.2928.265 3.643.929 2.71 2.4348 3.512 4.3046l2.8197 6.5615c.219.509.97.489 1.16-.03m1.6798 1.0969 6.5334-2.7758c2.1699-.9219 2.7218-3.6907 1.022-5.2905l-.068-.063c-1.6669-1.5469-4.4217-1.002-5.3706 1.0359L8.3566 11.135c-.234.503.295 1.0199.8159.7979m.373.87 6.6454-2.5119c2.2078-.8349 4.6206.745 4.5886 3.0398l-.002.09c-.048 2.2358-2.3938 3.7376-4.5536 2.9467l-6.6724-2.4418a.595.595 0 0 1-.006-1.1229m-.386 1.9269 6.4375 2.9767a3.2997 3.2997 0 0 1 1.6658 1.6989c.769 1.7998-.283 3.6396-1.9328 4.3016-1.6499.662-3.4097.235-4.2097-1.6359l-2.8027-6.5694c-.217-.509.328-1.009.8419-.772",
    ],
  },
  paddle_classic: { ...paddleMark, name: "Paddle Classic" },
  paddle_billing: { ...paddleMark, name: "Paddle Billing" },
  polar: {
    name: "Polar",
    viewBox: "0 0 1510 1510",
    round: true,
    paths: [
      "M679.51 -81.6641V571.332L232.436 124.258L123.483 233.21L570.558 680.285H-449.15V834.366H570.515L159.337 1245.55L268.291 1354.5L679.51 943.277V1553.91H833.592V-81.6641H679.51Z",
      "M1189.51 757.326C1189.51 550.283 1290.75 361.31 1444.36 246.645L1342.97 110.824C1147.75 256.556 1020.02 495.271 1020.02 757.326C1020.02 985.231 1118.44 1184.81 1268.48 1329L1370.05 1432.88L1491.24 1314.39L1387.8 1208.6L1386.79 1207.63C1265.9 1091.86 1189.51 934.764 1189.51 757.326Z",
    ],
  },
  stripe: {
    name: "Stripe",
    viewBox: "0 0 24 24",
    paths: [
      "M13.976 9.15c-2.172-.806-3.356-1.426-3.356-2.409 0-.831.683-1.305 1.901-1.305 2.227 0 4.515.858 6.09 1.631l.89-5.494C18.252.975 15.697 0 12.165 0 9.667 0 7.589.654 6.104 1.872 4.56 3.147 3.757 4.992 3.757 7.218c0 4.039 2.467 5.76 6.476 7.219 2.585.92 3.445 1.574 3.445 2.583 0 .98-.84 1.545-2.354 1.545-1.875 0-4.965-.921-6.99-2.109l-.9 5.555C5.175 22.99 8.385 24 11.714 24c2.641 0 4.843-.624 6.328-1.813 1.664-1.305 2.525-3.236 2.525-5.732 0-4.128-2.524-5.851-6.594-7.305h.003z",
    ],
  },
  edd: {
    name: "Easy Digital Downloads",
    shortName: "EDD",
    viewBox: "0 0 45 40",
    paths: [
      "M33.8344 0.793249L26.2129 23.4532C26.0533 23.9272 25.6092 24.2465 25.1103 24.2465H12.1939C11.665 24.2465 11.2027 23.8906 11.068 23.3784L10.9017 22.7465C10.7072 22.0081 11.2643 21.2864 12.0276 21.2864H15.2205C15.7211 21.2864 16.1634 20.9671 16.3231 20.4931L17.7233 16.3356C17.9778 15.5806 17.4157 14.8007 16.6208 14.8007H9.70603C9.1772 14.8007 8.71489 14.4448 8.58018 13.9326L8.45712 13.4636C8.26255 12.7252 8.81966 12.0035 9.58297 12.0035H21.0726C21.5715 12.0035 22.0155 11.6842 22.1752 11.2119L23.5787 7.05443C23.8332 6.29943 23.2727 5.51782 22.4762 5.51782H1.16489C0.40158 5.51782 -0.155522 6.23956 0.039048 6.97793L6.0674 29.8641C6.2021 30.3746 6.66442 30.7322 7.19325 30.7322H29.7701C30.2706 30.7322 30.7146 30.4129 30.8726 29.9389L38.4941 7.27893C38.6538 6.80498 39.0978 6.48569 39.5967 6.48569H41.4792C41.9781 6.48569 42.4221 6.16639 42.5818 5.69244L43.982 1.53494C44.2364 0.779944 43.6744 0 42.8794 0L34.9353 0C34.4348 0 33.9907 0.319295 33.8327 0.793249H33.8344Z",
      "M25.0763 39.8374C27.3168 39.8374 29.1331 38.0211 29.1331 35.7805C29.1331 33.54 27.3168 31.7237 25.0763 31.7237C22.8357 31.7237 21.0194 33.54 21.0194 35.7805C21.0194 38.0211 22.8357 39.8374 25.0763 39.8374Z",
      "M11.9768 40C14.2173 40 16.0336 38.1837 16.0336 35.9431C16.0336 33.7026 14.2173 31.8863 11.9768 31.8863C9.73623 31.8863 7.91992 33.7026 7.91992 35.9431C7.91992 38.1837 9.73623 40 11.9768 40Z",
    ],
  },
} satisfies Record<string, Mark>;

function isMarkedProvider(provider: string): provider is keyof typeof marks {
  return Object.hasOwn(marks, provider);
}

export function providerName(provider: string, format: "short" | "full" = "short"): string {
  const key = provider === "paddleclassic" ? "paddle_classic" : provider;
  if (!isMarkedProvider(key)) return provider;
  const mark: Mark = marks[key];
  return format === "short" ? (mark.shortName ?? mark.name) : mark.name;
}

export function ProviderMark({
  provider,
  size = 16,
  className,
  fallback = true,
}: {
  provider: string;
  size?: number;
  className?: string;
  fallback?: boolean;
}) {
  if (!isMarkedProvider(provider)) {
    return fallback ? (
      <HugeiconsIcon
        icon={Store01Icon}
        size={size}
        className={clsx("shrink-0", className)}
        aria-hidden="true"
      />
    ) : null;
  }

  const mark: Mark = marks[provider];
  return (
    <svg
      viewBox={mark.viewBox}
      width={size}
      height={size}
      className={clsx("shrink-0", mark.round && "rounded-full provider-round", className)}
      fill="currentColor"
      aria-hidden="true"
    >
      {mark.paths.map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}
