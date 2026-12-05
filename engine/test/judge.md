# The judge of the board

From `engine/`, run `node test/versus.mjs --out dir --blind`. Give an independent judge
only the numbered `judge-*.jpg` sheets and the instructions below. Keep `judge-key.json` private.

> Judge the two pictures in each row on their own merits. Both engines draw a
> world out of small cubes that can be broken. The heading tells you what a viewer
> should see. Ignore any tool bar, crosshair or overlay text unless the heading
> is about it.
>
> For each picture, ask whether the subject reads at once and how good it looks.
> Consider form, detail, light, material, weight and what the still conveys about
> motion. A score of 10 means a shipped modern game showing this at its best.
> Name the one thing the weaker picture most lacks beside the stronger.
>
> If either picture fails to show the subject at all, mark the row void. Say
> which picture fails and why. Read only the supplied sheets, in numeric order.
>
> Return raw JSON. Use the exact row keys in sheet order and give each row once.
> Use numeric A and B scores from 1 to 10. For a void row, use `"A"`, `"B"` or
> `"both"` and give a reason instead of scores. You may add a short `summary`
> of what separates the pictures. Follow this example shape.
>
> ```json
> {
>   "rows": [
>     {"key":"town","a":7,"b":5.5,"lack":"The buildings lack detail at street level."},
>     {"key":"glass","void":"B","reason":"The glass is outside the frame in B."}
>   ]
> }
> ```

Save the returned JSON to a file and run `node test/versus.mjs --out dir --grade return.json`.
The grader validates the saved return and prints a JSON report from the private key.
Repair void shots before judging them again. Before recording an `ahead` result,
look through the reference film for a better frame of the subject. Scores can
vary between judges.
