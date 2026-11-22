import { z } from "zod";
import { renderInstructions } from "../markdown";

export const buyerInstructionsOut = {
  install_instructions: z.string().nullable(),
  activate_instructions: z.string().nullable(),
  install_html: z.string().nullable(),
  activate_html: z.string().nullable(),
};

export function buyerInstructions({
  installInstructions,
  activateInstructions,
}: {
  installInstructions: string | null;
  activateInstructions: string | null;
}) {
  return {
    install_instructions: installInstructions,
    activate_instructions: activateInstructions,
    install_html: renderInstructions(installInstructions),
    activate_html: renderInstructions(activateInstructions),
  };
}
