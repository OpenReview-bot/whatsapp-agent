---
name: whatsapp-drafts
description: >
  Read the drafts the whatsapp-agent product has queued for its owner, explain why each one is waiting,
  and propose an edit in your own words. Use when someone asks what is pending, why a reply was held,
  or what the agent was about to send. Never approves, rejects or sends.
version: "1.0.0"
author: "Mamdouh Aboammar"
license: "MIT"
metadata:
  server: whatsapp-agent
  tier: read
---

# Drafts waiting for the owner

A draft is a reply the product wrote and did not send. It is a proposal: the owner reads it, edits it,
or discards it. The reasons it is waiting are part of the draft, not something to guess.

## Reading them

- `whatsapp_list_drafts` lists the pending drafts. Each one carries the customer's message, the
  proposed reply, a confidence, and the guard that held it: a commercial claim nothing backs, a tool
  call that needs approval, low confidence, a rule that denied the send, a human-mode turn.
- `whatsapp_get_messages` for the chat itself when the draft needs the conversation around it.

## Explaining a held draft

Say which guard held it, in plain words, and what would unblock it: the owner approves it, the owner
answers the question the agent could not answer, or the agent asks the customer something first. Do not
present a hold as an error; it is the product refusing to guess.

## Editing is suggesting

You may write a better reply and show it to the person you work for. You may not apply it: approving a
draft is the owner's act through the product's own surface, and `whatsapp_approve_draft` and
`whatsapp_reject_draft` are on the pack's must-not-call list.

If the owner asks you to make the product send something, that request goes to the owner, not through
this pack.
