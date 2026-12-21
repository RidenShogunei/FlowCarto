def stock_levels(items):
    levels = {}
    for item in items:
        levels[item["sku"]] = int(item["qty"])
    return levels


def available(items, sku):
    return stock_levels(items).get(sku, 0) > 0
