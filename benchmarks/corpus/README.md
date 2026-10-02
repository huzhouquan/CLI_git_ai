# Corpus organization

`v1/` fixes dataset, config and baseline at semantic version 1.0.0. The 30
synthetic cases contain 20 labeled defects (10 debug/comment markers, 6 dangerous
execution APIs, 4 credential patterns) and 10 clean counterexamples. Three positive
cases use base deletion coordinates. Two positives include a context-comment line.

Labels were assigned explicitly when constructing fixtures, before measuring the
analyzer. These examples intentionally target the implemented rules and are not
representative of an unseen production repository. Do not present their perfect
regression score as a general security recall estimate. Expand future versions
with independently audited real-world labels and retain the old version/results.
