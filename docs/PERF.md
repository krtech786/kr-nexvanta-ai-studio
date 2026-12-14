# Performance evidence

Measured by `pnpm test:perf` on 2026-12-14T10:19:22.300Z with Node v26.13.1 on android/arm64.
These are local loopback measurements on the machine that ran the check; they are not claims about a specific phone model.

| Operation | mean | p50 | p95 | max | budget | result |
| --- | --- | --- | --- | --- | --- | --- |
| health | 5ms | 4.5ms | 8.4ms | 17.6ms | 100ms | PASS |
| list_files | 5.4ms | 4.8ms | 8.6ms | 17.7ms | 250ms | PASS |
| file_write | 8.1ms | 7.8ms | 10.6ms | 19.8ms | 200ms | PASS |
| file_read | 5.6ms | 5.1ms | 7.4ms | 18ms | 120ms | PASS |
| journal | 5.9ms | 5.5ms | 8.2ms | 9.6ms | 200ms | PASS |
| concurrent_20 | 133.2ms | 133.2ms | 133.2ms | 133.2ms | 1500ms | PASS |
| checkpoint | 38.6ms | 38.6ms | 38.6ms | 38.6ms | 2500ms | PASS |
| journal_verify | 8.8ms | 8.8ms | 8.8ms | 8.8ms | 2000ms | PASS |
| agent_run | 109.6ms | 109.6ms | 109.6ms | 109.6ms | 30000ms | PASS |

Result: **all budgets met**.

