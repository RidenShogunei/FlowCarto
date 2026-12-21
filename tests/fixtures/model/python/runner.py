from inventory import available


def dispatch(order, items):
    if not available(items, order["sku"]):
        return "backorder"
    if int(order["qty"]) <= 0:
        return "rejected"
    return "shipped"


if __name__ == "__main__":
    print(dispatch({"sku": "A-1", "qty": 2}, [{"sku": "A-1", "qty": 5}]))
