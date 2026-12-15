"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@tesserix/web";
import { LawfulBasisHint, LawfulBasisSelect } from "@/components/kit/lawful-basis-select";
import { followUpSignupAction } from "./actions";
import { organisationNameFromEmail } from "./follow-up";

/** "Follow up" on an abandoned row; becomes a link to the CRM lead once added. */
export function FollowUpButton({ sessionId, email }: { sessionId: string; email: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(() => organisationNameFromEmail(email));
  const [basis, setBasis] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [organisationId, setOrganisationId] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (organisationId) {
    return (
      <Link className="underline underline-offset-4" href={`/platform/crm/${organisationId}`}>
        In CRM →
      </Link>
    );
  }

  const confirm = () =>
    startTransition(async () => {
      const result = await followUpSignupAction({
        sessionId,
        email,
        name,
        lawfulBasis: basis ?? "",
      });
      if (result.ok) {
        setOrganisationId(result.organisationId);
        setOpen(false);
      } else {
        setError(result.message);
      }
    });

  const id = `follow-up-${sessionId}`;
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        Follow up
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[425px]">
          <DialogHeader>
            <DialogTitle>Follow up</DialogTitle>
            <DialogDescription>
              They started a mark8ly store and stopped. This adds them to the CRM as a lead for
              mark8ly.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-name`}>Organisation name</Label>
              <Input
                id={`${id}-name`}
                value={name}
                maxLength={200}
                disabled={pending}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-basis`}>Lawful basis</Label>
              <LawfulBasisSelect
                id={`${id}-basis`}
                value={basis}
                onValueChange={setBasis}
                disabled={pending}
              />
              <LawfulBasisHint value={basis} />
            </div>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={pending || !basis || !name.trim()}
              onClick={confirm}
            >
              {pending ? "Please wait…" : "Add to CRM"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
