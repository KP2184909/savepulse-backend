# International company requests

Only the verified account can submit or read its current request. This is not a paid subscription. Updating replaces the previous request. Explicit withdrawal with a valid Thai domestic profile clears it. No tax decision is accepted from a browser.

Use the restricted production SQL editor for the review queue. Do not publish results or expose scheduler_state through a public dashboard.

```sql
select value->'companyReview'->>'requestedAt' as submitted,
       value->'companyReview'->>'reference' as reference,
       value->>'email' as verified_contact,
       value->'companyReview'->>'company' as company,
       value->'companyReview'->>'country' as registration,
       value->'companyReview'->>'serviceUseCountry' as place_of_use,
       value->'companyReview'->>'plan' as plan,
       value->'companyReview'->'checks' as checks
from public.scheduler_state
where key like 'billing:v2:live:%' and value->'companyReview'->>'state' = 'pending'
order by submitted;
```

Verify company status, service use, any mixed use, destination obligations and Thai VAT treatment with accounting. Document evidence for each transaction, including payment evidence for export treatment (https://www.rd.go.th/3288.html). Do not edit state to release a payment. International charging needs an approved tax treatment, matching Stripe settings, invoice and credit note support and end-to-end testing. Thai checkout remains separate.
