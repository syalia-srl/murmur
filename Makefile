.PHONY: test affected lint-docs book package release-test

test affected: lint-docs book
	python3 scripts/check.py $@

lint-docs:
	rift check

book:
	uvx --from 'scriptorium[pdf] @ git+https://github.com/gia-uh/scriptorium@v0.14.0' scriptorium render docs/scriptorium.yaml

package:
	python3 scripts/package.py

release-test: test package
	engine/tests/speech.sh dist/murmur
	node tests/browser.mjs
