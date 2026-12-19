# Workflow Overview

The default research workflow has eight steps:

0. Research
1. Concept
2. Setting
3. Storyboard
4. Image Prompts
5. Video Prompts
6. Execution Plan
7. Publish materials

If the project already has a complete script, use `--start-from script` or disable `workflow.research_step.enabled` and run Step 1 through Step 7.

Step 3 and Step 4 must stay frame-aligned. Step 6 is an execution plan system, not just a checklist.

Agile direct-to-video and flexible keyframes (D63): projects can configure `workflow.profile` (`standard | agile`) and `workflow.keyframe_mode` (`all | on_demand | skip`). Individual shots can opt in with keyframes under `skip` or drop/skip keyframes under `all`; switching modes only changes rules and display and never deletes existing prompts or media. Legacy projects without these fields keep the default `all` behavior.
