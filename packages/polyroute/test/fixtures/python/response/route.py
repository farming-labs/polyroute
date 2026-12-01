from polyroute import Request, Response


class Status(int):
    pass


_retained = None
_served = 0
_kept = None


def GET(request: Request) -> Response:
    global _served
    _served += 1
    case = request.query.get("case", "default")
    if case == "mebibyte":
        return Response(bytes(1 << 20), headers={"x-served": str(_served)})
    if case == "request":
        return Response.json({
            "method": request.method,
            "url": request.url,
            "path": request.path,
            "query": request.query,
            "headers": request.headers,
        })
    if case == "lookup":
        return Response.json({
            "get": request.headers.get("X-Probe"),
            "item": request.headers["X-PROBE"],
            "in": "X-Probe" in request.headers,
            "missing": request.headers.get("X-Missing", "none"),
            "q": request.query["q"],
        })
    if case in ("short", "long", "length", "header-name", "header-value", "forbidden", "two-lengths", "latin1", "binary", "empty"):
        headers = {
            "short": [("content-length", "2")],
            "long": [("content-length", "10")],
            "length": [("content-length", "wrong")],
            "header-name": [("bad name", "value")],
            "header-value": [("x-probe", "bad\nvalue")],
            "forbidden": [("connection", "close")],
            "two-lengths": [("content-length", "4"), ("content-length", "4")],
            "latin1": [("x-probe", "café")],
        }.get(case, [])
        return Response(b"" if case == "empty" else bytes([0, 255, 128, 1]), headers=headers)
    if case == "text":
        return Response("snow ☃")
    if case == "html":
        return Response("<p>snow</p>", headers={"Content-Type": "text/html"})
    status = {
        "created": 201,
        "float": 200.0,
        "negative": -1,
        "huge": 65536,
        "unassigned": 700,
        "string": "200",
        "subclass": Status(200),
    }.get(case, 200)
    headers = None
    if case == "mapping":
        headers = {"X-Probe": "one", "Content-Type": "custom/test"}
    elif case == "cookies":
        headers = [("set-cookie", "a=1"), ("set-cookie", "b=2")]
    elif case == "generator":
        headers = (("x-" + str(index), str(index)) for index in range(2))
    if case in ("cycle", "object"):
        value = [] if case == "cycle" else object()
        if case == "cycle":
            value.append(value)
        try:
            Response.json(value)
        except (ValueError, TypeError):
            return Response.json({"recovered": True})
        raise AssertionError("JSON encoding accepted an invalid value")
    return Response.json({"text": "☃", "numbers": [1, 1.25, True, None]}, status, headers)


def POST(request: Request) -> Response:
    global _retained, _kept
    case = request.query.get("case")
    if case == "retain":
        if _retained is None:
            _retained = request
        return Response(_retained.body, headers={"x-url": _retained.url})
    if case == "unread":
        unread = [name for name in ("headers", "body") if name not in vars(request)]
        return Response.json(
            {"unread": unread, "body": request.text(), "probe": request.headers.get("x-probe")}
        )
    if case == "keep":
        _kept = request
        return Response("kept")
    if case == "kept":
        if _kept is None:
            return Response(status=404)
        return Response(_kept.body, headers={"x-url": _kept.url})
    return Response(request.body, headers={"x-method": request.method})
