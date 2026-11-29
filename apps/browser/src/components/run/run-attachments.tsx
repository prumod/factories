import type { RunStakeAttachment } from "@factory/api";
import { Link } from "@tanstack/react-router";

import { CitedLines, StakeGradeBadge, StakeKindBadge } from "@/components/stake-badges";

export function RunAttachments({ factory, attachments }: { factory: string; attachments: Array<RunStakeAttachment> }) {
  if (attachments.length === 0) return null;
  return (
    <section aria-labelledby="run-stakes-heading" className="border-t px-6 py-5">
      <h2 id="run-stakes-heading" className="mb-3 text-sm font-semibold">
        Stakes
      </h2>
      <table className="w-full table-fixed text-sm">
        <thead>
          <tr className="text-left text-xs text-muted-foreground">
            <th className="w-1/4 px-3 py-2 font-medium">Stake</th>
            <th className="w-28 px-3 py-2 font-medium">Attachment</th>
            <th className="w-24 px-3 py-2 font-medium">Grade</th>
            <th className="w-24 px-3 py-2 font-medium">Violations</th>
            <th className="px-3 py-2 font-medium">Notes</th>
          </tr>
        </thead>
        <tbody>
          {attachments.map((attachment) => (
            <tr key={attachment.stake} className="border-t align-top">
              <td className="px-3 py-3">
                <Link
                  to="/factories/$factory/stakes"
                  params={{ factory }}
                  className="font-mono font-medium hover:underline"
                >
                  {attachment.stake}
                </Link>
                <p className="mt-1 text-xs text-muted-foreground">{attachment.rule}</p>
              </td>
              <td className="px-3 py-3">
                <StakeKindBadge kind={attachment.kind} />
              </td>
              <td className="px-3 py-3">
                {attachment.grade ? (
                  <StakeGradeBadge grade={attachment.grade} />
                ) : attachment.kind === "unaided" ? (
                  <span className="text-muted-foreground">Pending</span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </td>
              <td className="px-3 py-3 tabular-nums">
                {attachment.violationCount !== null ? (
                  attachment.violationCount
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </td>
              <td className="px-3 py-3">
                {attachment.reason ? (
                  <>
                    <p className="break-words text-sm text-muted-foreground">{attachment.reason}</p>
                    <CitedLines lines={attachment.citedLines} />
                  </>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
