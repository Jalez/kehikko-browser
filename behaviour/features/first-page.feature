Feature: The first page, as soon as Browser has started
  Browser gets its browser ready out of sight while it starts, so the first page opened is shown as quickly as any after it, and nothing of that is ever seen.

  @UC-BROWSER-27
  Scenario: Browser starts with nothing shown
    Then Browser shows nothing

  @UC-BROWSER-28
  Scenario: The first page opened is shown promptly
    When I open the target page
    Then its picture is on Browser's view within 5 seconds of my pressing Enter
