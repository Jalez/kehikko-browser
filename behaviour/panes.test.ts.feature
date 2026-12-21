Feature: Browser panes

  @UC-BROWSER-22
  Scenario: I close a slotted page
    When I close a slotted page
    Then the pane stays closed
