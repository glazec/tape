"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bot, ChevronDown, FileText, Plus, CloudUpload as UploadCloud } from "kubai-icons-react/line";

import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

const sourceShortcuts = [
  { icon: Bot, label: "From a meeting link", source: "link" },
  { icon: UploadCloud, label: "Upload a recording", source: "recording" },
  { icon: FileText, label: "Paste a transcript", source: "transcript" },
] as const;

/**
 * The primary create action, with the common sources one step away so the
 * chooser page is only needed when someone wants to browse.
 */
export function NewMeetingMenu({ active = false }: { active?: boolean }) {
  const router = useRouter();

  return (
    <div className="flex items-center sm:ml-2">
      <Link
        href="/meetings/new"
        aria-current={active ? "page" : undefined}
        data-telemetry-action="nav_meetings_new"
        className={cn(
          buttonVariants({ variant: "brand", size: "sm" }),
          "relative min-h-8 rounded-r-none pl-2.5 pr-2 shadow-none after:absolute after:inset-x-0 after:-inset-y-1.5 sm:pl-3 sm:pr-2.5 sm:after:hidden",
        )}
      >
        {/* Phones keep the whole header on one line with an icon. */}
        <Plus aria-hidden="true" className="sm:hidden" />
        <span className="max-sm:sr-only">New meeting</span>
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label="Choose how to add a meeting"
              className="relative min-h-8 rounded-l-none border-l border-l-primary-foreground/25 pl-1.5 pr-2 shadow-none after:absolute after:inset-x-0 after:-inset-y-1.5 sm:after:hidden"
              size="sm"
              variant="brand"
              type="button"
            />
          }
        >
          <ChevronDown aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {sourceShortcuts.map((shortcut) => (
            <DropdownMenuItem
              key={shortcut.source}
              onClick={() =>
                router.push(`/meetings/new?source=${shortcut.source}`)
              }
            >
              <shortcut.icon aria-hidden="true" />
              {shortcut.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
