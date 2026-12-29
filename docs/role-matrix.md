# Veltro Role & Permission Matrix

| Capability | `MEMBER` (Pending KYC) | `MEMBER` (Approved KYC) | `BUYER` | `SUPPORT` | `COMPLIANCE` | `TREASURY` | `ADMIN` |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Browse Live Bids (`GET /v1/bids`) | Yes | Yes | Yes | — | — | — | — |
| Quote & Create Order (`POST /v1/quotes`, `/v1/orders`) | No (`403 KYC_REQUIRED`) | Yes | Yes | No | No | No | No |
| Post & Edit Buyer Bids (`POST/PATCH /v1/bids`) | No | No | Yes | No | No | No | No |
| Report Paid / Release Order | — | Yes (Participant) | Yes (Buyer) | No | No | No | No |
| Evidence Download (`GET /v1/evidence/:id`) | No | Order Participant | Order Participant | No (`403`) | Yes | Yes | Yes |
| Support Masked Search (`/v1/ops/orders`) | No | No | No | Yes | Yes | Yes | Yes |
| Propose Dispute Outcome (`POST /v1/ops/cases`) | No | No | No | Yes | Yes | No | Yes |
| Dual-Approve Dispute Outcome (`approver != reviewer`) | No | No | No | No (`403`) | Yes | No (`403`) | Yes |
| Risk Holds & Buyer Review (`/v1/ops/risk`) | No | No | No | No (`403`) | Yes | No (`403`) | Yes |
| Treasury Reconciliation & Pause (`/v1/ops/treasury`) | No | No | No | No (`403`) | No (`403`) | Yes | Yes |
| Config Versioning & Launch Gates (`/v1/ops/admin`) | No | No | No | No (`403`) | No (`403`) | No (`403`) | Yes |
| Formula-Safe CSV Export (`/v1/ops/reports`) | No | No | No | No (`403`) | Yes | Yes | Yes |
