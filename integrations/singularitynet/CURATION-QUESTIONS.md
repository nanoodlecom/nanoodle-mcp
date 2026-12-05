# Foundation curation + legal — question list

The listing path is permissioned (Cycle 1 evidence): Foundation
curation review + due diligence + a signed legal agreement + a
snet-dapp UI PR stand between registration and visibility. These are
the questions to put to the Foundation **before** Mikkel's custody
decision is spent on keys and hosting — several answers change which
variant (self-hosted vs HaaS) is even eligible. Prepared 2026-11-30;
no contact has been made.

## Eligibility + process
1. What are the current curation criteria for a new organisation, and
   what evidence does due diligence require (entity type, jurisdiction,
   beneficial ownership)?
2. Is there a published timeline or SLA for curation review, and a
   named contact for the process?
3. Does curation happen per-organisation or per-service? If we register
   10-15 services, are they reviewed as a batch?
4. What makes a service fail curation? Are reasons given, and is there
   an appeal/revision path?

## The legal agreement
5. What does the signed agreement cover: IP in the service outputs,
   liability for model-generated content, uptime/SLA commitments,
   termination and delisting terms?
6. Who is the counterparty (which Foundation entity), and is the
   agreement negotiable or take-it-or-leave-it?
7. Does the agreement restrict offering the same services on other
   marketplaces or our own rails concurrently?

## Money + pricing
8. Are there rules on pricing (minimums, FET-only, price-change
   frequency) beyond the MPE mechanics?
9. Does the Foundation or marketplace take any percentage of service
   revenue today, or is one planned?
10. Free-call tiers: are there policy limits on free calls per service,
    and does the Foundation's web2 free-call signer programme apply to
    new services?

## Hosting + keys
11. Is self-hosting (own snet-daemon + ETCD) fully supported for new
    listings, or are new services steered to a hosted (HaaS) provider?
12. If HaaS: which providers are approved, and does the Foundation
    require disclosure of the hosting arrangement at curation?
13. Are there security requirements for custodied keys (the metering +
    free-call keys) — HSM, multisig, audit?

## Content + compliance
14. Our services are multi-model AI workflows (image restoration,
    translation, claim grading, token-risk analysis). Are any of these
    categories restricted or extra-reviewed (health-adjacent grading,
    financial-adjacent analysis)?
15. What disclaimers, if any, must the service metadata or outputs
    carry for those categories?
16. Data handling: callers send images/documents through the daemon.
    Are there retention, logging, or jurisdiction requirements on the
    service operator?

## Visibility
17. After registration, what exactly does the snet-dapp UI PR require,
    who reviews it, and what is the typical merge latency?
18. Is marketplace search/ranking purely catalogue-based, or is there
    any usage-based surfacing a new service should plan around?

Answers go into this file as an addendum with dates and the answering
party named; the custody recommendation in the ledger updates from
them (Q11-13 can flip it on their own).
