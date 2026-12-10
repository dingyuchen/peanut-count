# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["beancount==3.2.3", "fava==1.30.16"]
# ///

import sys
from datetime import date
from decimal import Decimal

from fava.core import FavaLedger

ledger = FavaLedger(sys.argv[1])
assert not ledger.errors, ledger.errors
assert ledger.options["operating_currency"] == ["SGD"]
assert ledger.budgets.calculate(
    "Expenses:Coffee", date(2026, 2, 1), date(2027, 2, 1)
)["SGD"] > Decimal("0")
