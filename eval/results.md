| Metric | Value |
|---|---|
| Questions | 25 (20 in scope, 5 out of scope) |
| Retrieval hit-rate @1 / @5 | 100% / 100% |
| Retrieval MRR | 1.00 |
| Answer correctness (in scope, LLM judge) | 100% |
| Out-of-scope correctly refused | 100% |
| Overall correct | 100% |
| Latency p50 / p95 (answered) | 1.0 s / 2.0 s |
| Generation calls that needed a fallback model | 22 / 22 |
| Avg tokens in → out | 777 → 31 |
| Est. cost for the whole run (paid-tier prices) | $0.0020 |
| Best-chunk similarity: in-scope min / median, out-of-scope max | 0.643 / 0.757, 0.697 |

Run on 2026-12-03 · chat model(s): gemini-3.5-flash-lite · judge: gemini-3.1-flash-lite · embeddings: gemini-embedding-001 · top-k 5 · threshold 0.6

| id | result | status | hit rank | top sim | judge / reason |
|---|---|---|---|---|---|
| q01 | ✅ | answered | 1 | 0.795 | The answer correctly identifies the 24-hour timeframe specified in the reference. |
| q02 | ✅ | answered | 1 | 0.760 | The answer correctly identifies the 30-day deadline and the condition for an extension, which are the primary facts. |
| q03 | ✅ | answered | 1 | 0.755 | The answer accurately includes the timeframe (90 days after closure) and the role (Quality Engineer) specified in the reference. |
| q04 | ✅ | answered | 1 | 0.643 | The answer accurately lists all the required roles mentioned in the reference. |
| q05 | ✅ | answered | 1 | 0.727 | The answer correctly identifies the threshold of USD 2,000 for triggering a formal corrective action. |
| q06 | ✅ | answered | 1 | 0.819 | The answer correctly states the required review frequency of at least every 2 years. |
| q07 | ✅ | answered | 1 | 0.796 | The answer accurately states the retention period specified in the reference. |
| q08 | ✅ | answered | 1 | 0.757 | The answer correctly identifies the required stamp, which is the primary instruction for marking the documents. |
| q09 | ✅ | answered | 1 | 0.772 | The answer correctly states the 6-month calibration interval provided in the reference. |
| q10 | ✅ | answered | 1 | 0.769 | The answer accurately conveys the meaning of the red calibration label as described in the reference. |
| q11 | ✅ | answered | 1 | 0.753 | The answer accurately reflects the information provided in the reference. |
| q12 | ✅ | answered | 1 | 0.716 | The answer accurately reflects all the key steps and requirements outlined in the reference. |
| q13 | ✅ | answered | 1 | 0.745 | The answer accurately captures the disqualification criteria mentioned in the reference. |
| q14 | ✅ | answered | 1 | 0.743 | The answer correctly states that an on-site audit is required for heat treatment suppliers regardless of ISO 9001 certification. |
| q15 | ✅ | answered | 1 | 0.791 | The answer correctly identifies the AQL value of 1.0 as specified in the reference. |
| q16 | ✅ | answered | 1 | 0.712 | The answer accurately reflects the condition specified in the reference. |
| q17 | ✅ | answered | 1 | 0.794 | The answer correctly identifies the frequency, timing, and chair of the management review, while adding relevant extra information. |
| q18 | ✅ | answered | 1 | 0.794 | The answer correctly identifies the 14-day timeframe and the trigger event (receiving the report). |
| q19 | ✅ | answered | 1 | 0.719 | The answer correctly identifies the excluded clause and the reason provided in the reference, while adding relevant context. |
| q20 | ✅ | answered | 1 | 0.734 | The answer correctly identifies the minimum time requirement of 4 weeks. |
| o01 | ✅ | not_found | – | 0.536 | correctly refused |
| o02 | ✅ | not_found | – | 0.520 | correctly refused |
| o03 | ✅ | not_found | – | 0.426 | correctly refused |
| o04 | ✅ | not_found | – | 0.697 | correctly refused |
| o05 | ✅ | not_found | – | 0.625 | correctly refused |
