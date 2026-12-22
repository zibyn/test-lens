.PHONY: verify evaluate

NODE ?= node

verify:
	$(NODE) --test test/verify.test.js test/design-comparison.test.js

evaluate:
	$(NODE) bin/evaluate.js
